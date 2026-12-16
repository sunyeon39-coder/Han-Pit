/**
 * layout_notifications/{uid} 에 seat_assigned 가 기록되면 users/{uid}.fcmToken 으로 FCM 전송.
 * (레이아웃 / 통합 배치도 / 동일 Firestore 경로를 쓰는 모든 배치 흐름 공통 처리)
 *
 * - OS 알림 tag: hanpit-seat-{uid} (사용자당 1개, 잠금 화면은 최신 배치로 갱신)
 * - createdAt 30분 초과 문서는 FCM 생략 (재시도·늦은 트리거만 차단)
 * - dedupKey 는 Cloud Function 내부 중복 전송 방지용
 *
 * 런타임: Node.js 22 (firebase.json functions.runtime) — 2026-10 Node 20 지원 종료로 업그레이드
 *
 * 배포: Blaze 플랜에서
 *   cd functions && npm install && cd .. && firebase deploy --only functions
 *
 * 알림 클릭 시 열릴 절대 URL을 쓰려면 functions/.env 에 다음을 넣고 배포하세요:
 *   APP_ORIGIN=https://sunyeon39-coder.github.io/Han-Pit
 * (끝에 슬래시 없이, GitHub Pages 실제 호스트로 맞춤)
 */
const {setGlobalOptions} = require("firebase-functions/v2");
const {onDocumentWritten} = require("firebase-functions/v2/firestore");
const {onSchedule} = require("firebase-functions/v2/scheduler");
const {initializeApp} = require("firebase-admin/app");
const {getFirestore, FieldValue} = require("firebase-admin/firestore");
const {getMessaging} = require("firebase-admin/messaging");
const {seatNotifyDocPath, seatNotifySkipReason} = require("./seat-notify-guard");
const {buildSeatAlertNotifier, normAlertKind} = require("./seat-alert");

setGlobalOptions({region: "asia-northeast3"});

initializeApp();

const db = getFirestore();
const messaging = getMessaging();

const {
  toMillis,
  buildDedupKey,
  buildSeatNotifyTag,
  STALE_SEAT_NOTIFY_MAX_AGE_MS,
  PUSH_APP_TITLE,
  pushLangOf,
  PUSH_TEXT,
  buildSeatAssignedPushBody,
  resolveTargetUrlForPush,
  deadTokenWrite
} = require("./push-common");

/**
 * layout_notifications/{uid} 문서 하나에 대해 dedup 체크 후 실제로 FCM을 보낸다.
 * onDocumentWritten 트리거(즉시 발송 가능한 경우)와 sendDueLayoutSeatNotifications
 * 스케줄러(notifyAt 지연 발송) 양쪽에서 공유한다.
 */
async function sendSeatAssignedNotificationIfDue(uid, notifyRef, after) {
  if (String(after.type || "").trim() !== "seat_assigned") return;
  if (after.acknowledged === true) return;

  const dedupKey = buildDedupKey(uid, after);
  const notifyTag = buildSeatNotifyTag(uid);
  const createdMs = toMillis(after.createdAt);
  const userRef = db.doc(`users/${uid}`);

  if (createdMs > 0 && Date.now() - createdMs > STALE_SEAT_NOTIFY_MAX_AGE_MS) {
    try {
      // acknowledged:true 로 같이 표시해 sendDueLayoutSeatNotifications 의
      // acknowledged==false 필터에서 빠지게 한다 — 안 그러면 아무도 안 연
      // 오래된 알림이 매 분 스윕 쿼리에 영원히 다시 걸려 쌓이고, 그러다 보면
      // limit(SEAT_NOTIFY_SWEEP_LIMIT) 때문에 정작 방금 도래한 새 알림이
      // 뒤로 밀려 못 보내지는 상황까지 생길 수 있다.
      await notifyRef.set(
        {fcmSeatNotifyDedupKey: dedupKey, fcmSeatNotifySending: FieldValue.delete(), acknowledged: true},
        {merge: true}
      );
    } catch (e) {
      console.error("[notifyLayoutSeatAssigned] stale notify mark failed", uid, e);
    }
    console.info("[notifyLayoutSeatAssigned] skip stale FCM", uid, createdMs);
    return;
  }

  // notifyAt(교대 공개 시점, REVEAL) 이 아직 안 지났으면 여기서는 보내지 않는다 —
  // sendDueLayoutSeatNotifications 스케줄러가 그 시점 이후에 다시 훑어서 보낸다.
  // notifyAt 이 없는(예전/다른 경로) 문서는 createdAt 기준으로 즉시 발송(기존 동작 유지).
  const notifyAtMs = toMillis(after.notifyAt) || createdMs;
  if (notifyAtMs > Date.now()) {
    return;
  }

  const userSnapPromise = userRef.get();
  let shouldSend = false;
  try {
    shouldSend = await db.runTransaction(async (tx) => {
      const snap = await tx.get(notifyRef);
      if (!snap.exists) return false;
      const cur = snap.data() || {};
      if (String(cur.fcmSeatNotifyDedupKey || "") === dedupKey) return false;
      if (String(cur.fcmSeatNotifySending || "") === dedupKey) return false;
      // 연속 배치(빠르게 다시 배정)로 이 트리거가 처리되는 사이 문서가 이미 더 최신
      // createdAt(다음 배치)으로 덮어써졌다면, 이 이벤트는 지나간 배치다 — 그대로 보내면
      // "방금 온 알림"이 최신 배치가 아니라 한 단계 전 배치를 가리키는 것처럼 보인다.
      // 최신 배치는 자신의 트리거 이벤트에서 별도로 알림을 보내므로 여기선 건너뛴다.
      const curCreatedMs = toMillis(cur.createdAt);
      if (curCreatedMs > createdMs) {
        console.info("[notifyLayoutSeatAssigned] skip superseded FCM", uid, createdMs, "-> latest", curCreatedMs);
        return false;
      }
      // 배치확인 후 취소됐으면 절대 보내지 않는다 — 알림 문서 종류와 좌석 문서(지금도 그 사람인지)를 다시 확인.
      const seatPath = seatNotifyDocPath(cur);
      const seatSnap = seatPath ? await tx.get(db.doc(seatPath)) : null;
      const seatData = seatSnap ? (seatSnap.exists ? seatSnap.data() || {} : null) : undefined;
      const skip = seatNotifySkipReason(uid, cur, dedupKey, (c) => buildDedupKey(uid, c), seatData);
      if (skip) {
        console.info("[notifyLayoutSeatAssigned] skip FCM:", skip, uid, cur.seatLabel || cur.seatId || "");
        return false;
      }
      tx.set(notifyRef, {fcmSeatNotifySending: dedupKey}, {merge: true});
      return true;
    });
  } catch (e) {
    console.error("[notifyLayoutSeatAssigned] dedup transaction failed", uid, e);
    return;
  }
  if (!shouldSend) return;

  const userSnap = await userSnapPromise;
  const token = userSnap.exists ? String(userSnap.get("fcmToken") || "").trim() : "";
  if (!token) {
    await notifyRef.set(
      {fcmSeatNotifyDedupKey: dedupKey, fcmSeatNotifySending: FieldValue.delete()},
      {merge: true}
    );
    return;
  }

  const title = PUSH_APP_TITLE;
  // 배치확인 후 0~10분 사이 다른 좌석으로 옮겨진 경우 — 앞서 받은 알림과 헷갈리지 않게 표시.
  const lang = pushLangOf(userSnap);
  const body = after.seatChanged === true
    ? PUSH_TEXT[lang].changed(buildSeatAssignedPushBody(after, lang))
    : buildSeatAssignedPushBody(after, lang);
  const targetUrl = resolveTargetUrlForPush(after.targetUrl);

  void userRef.set({appBadgeCount: FieldValue.increment(1)}, {merge: true}).catch((e) => {
    console.error("[notifyLayoutSeatAssigned] badge increment failed", uid, e);
  });

  try {
    // 웹: notification 페이로드 + SW showNotification 이 겹치면 모바일에서 알림이 2개 뜸 → data-only
    await messaging.send({
      token,
      data: {
        title,
        body,
        targetUrl,
        appBadgeCount: "1",
        dedupKey,
        notifyTag,
        uid
      },
      android: {priority: "high"},
      apns: {
        headers: {"apns-priority": "10"},
        payload: {aps: {contentAvailable: true}}
      },
      webpush: {
        fcmOptions: {link: targetUrl},
        headers: {
          Urgency: "high",
          TTL: "86400"
        }
      }
    });
    await notifyRef.set(
      {fcmSeatNotifyDedupKey: dedupKey, fcmSeatNotifySending: FieldValue.delete()},
      {merge: true}
    );
  } catch (err) {
    const code = String(err?.code || "");
    console.error("[notifyLayoutSeatAssigned] FCM send failed", uid, code, err?.message || err);
    void userRef.set({appBadgeCount: FieldValue.increment(-1)}, {merge: true}).catch(() => {});
    if (code === "messaging/invalid-registration-token" || code === "messaging/registration-token-not-registered") {
      await userRef.set(deadTokenWrite(token), {merge: true});
      await notifyRef.set(
        {fcmSeatNotifyDedupKey: dedupKey, fcmSeatNotifySending: FieldValue.delete()},
        {merge: true}
      );
      return;
    }
    await notifyRef.set({fcmSeatNotifySending: FieldValue.delete()}, {merge: true});
    throw err;
  }
}

/**
 * 배치확인 후 10분(SEAT_SWAP_SETTLE_MS) 안에 그 배치가 취소(seat_cleared)됐는데 이전 좌석
 * 알림이 이미 발송된 경우 — 같은 OS 알림 tag 로 "배치 취소"를 보내 잠금 화면에 이전 좌석이
 * 그대로 남아 근무자가 헷갈리지 않게 한다. 다른 좌석으로 다시 배치되면 그 알림이 이 tag 를
 * 다시 덮어쓴다("[배치 변경]").
 */
async function sendSeatCancelledNotificationIfNeeded(uid, notifyRef, before, after) {
  if (String(before.type || "").trim() !== "seat_assigned") return;
  if (String(after.type || "").trim() !== "seat_cleared") return;
  const sentKey = buildDedupKey(uid, before);
  if (String(before.fcmSeatNotifyDedupKey || "") !== sentKey) return; // 이전 배치 알림이 안 나갔음
  const createdMs = toMillis(before.createdAt);
  if (!createdMs || Date.now() - createdMs > SEAT_SWAP_SETTLE_MS) return;

  const cancelKey = `cancel|${sentKey}`;
  let claimed = false;
  try {
    claimed = await db.runTransaction(async (tx) => {
      const snap = await tx.get(notifyRef);
      if (!snap.exists) return false;
      const cur = snap.data() || {};
      // 그 사이 다른 좌석에 다시 배치됐다면 그 배치 알림이 tag 를 덮어쓴다 — 취소는 생략.
      if (String(cur.type || "").trim() !== "seat_cleared") return false;
      if (String(cur.fcmSeatCancelKey || "") === cancelKey) return false;
      tx.set(notifyRef, {fcmSeatCancelKey: cancelKey}, {merge: true});
      return true;
    });
  } catch (e) {
    console.error("[notifyLayoutSeatAssigned] cancel claim failed", uid, e);
    return;
  }
  if (!claimed) return;

  const userSnap = await db.doc(`users/${uid}`).get();
  const token = userSnap.exists ? String(userSnap.get("fcmToken") || "").trim() : "";
  if (!token) return;

  const targetUrl = resolveTargetUrlForPush(before.targetUrl);
  try {
    await messaging.send({
      token,
      data: {
        title: PUSH_APP_TITLE,
        body: PUSH_TEXT[pushLangOf(userSnap)].cancelled(buildSeatAssignedPushBody(before, pushLangOf(userSnap))),
        targetUrl,
        appBadgeCount: "",
        dedupKey: cancelKey,
        notifyTag: buildSeatNotifyTag(uid),
        uid
      },
      android: {priority: "high"},
      apns: {
        headers: {"apns-priority": "10"},
        payload: {aps: {contentAvailable: true}}
      },
      webpush: {
        fcmOptions: {link: targetUrl},
        headers: {Urgency: "high", TTL: "600"}
      }
    });
  } catch (err) {
    const code = String(err?.code || "");
    console.error("[notifyLayoutSeatAssigned] cancel FCM failed", uid, code, err?.message || err);
    if (code === "messaging/invalid-registration-token" || code === "messaging/registration-token-not-registered") {
      await db.doc(`users/${uid}`).set(deadTokenWrite(token), {merge: true});
    }
  }
}

exports.notifyLayoutSeatAssigned = onDocumentWritten(
  {
    document: "layout_notifications/{uid}",
    region: "asia-northeast3",
    minInstances: 1
  },
  async (event) => {
    const change = event.data;
    if (!change.after.exists) return;

    const after = change.after.data();
    if (!after) return;

    const uid = String(event.params.uid || "").trim();
    if (!uid) return;

    const before = change.before.exists ? change.before.data() || {} : null;
    if (before) {
      await sendSeatCancelledNotificationIfNeeded(uid, change.after.ref, before, after);
    }

    await sendSeatAssignedNotificationIfDue(uid, change.after.ref, after);
  }
);

const SEAT_NOTIFY_SWEEP_LIMIT = 200;
const SEAT_NOTIFY_SWEEP_MAX_PAGES = 10;
/**
 * 스윕 하한 — notifyAt 은 배치확인 시각(이어받은 착석 포함, 최대 20분 전)+REVEAL 이라 createdAt 보다
 * 최대 ~20분 이를 수 있다. 이보다 오래된 문서는 createdAt 이 STALE(30분)을 넘겨 어차피 안 보낸다.
 */
const SEAT_NOTIFY_SWEEP_WINDOW_MS = 90 * 60 * 1000;

/**
 * notifyAt(교대 공개 시점, REVEAL) 이 지났지만 아직 못 보낸 배치 알림을 1분마다 훑어 발송한다.
 * notifyLayoutSeatAssigned 는 문서가 "쓰여질 때"만 실행되므로, notifyAt 이 미래인 채로 쓰여진
 * 문서는(교대 5분 전 지연) 그 시점에 별도 쓰기가 없는 한 그 트리거만으로는 다시 실행되지 않는다.
 */
exports.sendDueLayoutSeatNotifications = onSchedule(
  {
    schedule: "* * * * *",
    timeZone: "Asia/Seoul",
    region: "asia-northeast3"
  },
  async () => {
    const now = Date.now();
    // 이미 보냈지만 아직 확인(acknowledged) 안 된 알림도 이 조건에 계속 걸린다. 예전엔 limit 200 한
    // 페이지만 notifyAt 오름차순으로 읽어, 그런 지난 알림이 200건 넘게 쌓이면 방금 도래한 알림이
    // 뒤로 밀려 못 나갔다. (1) 아래 하한으로 어차피 stale 처리될 오래된 문서는 빼고 (2) 페이지를
    // 끝까지 넘기며 (3) 이미 보낸 건 트랜잭션 없이 건너뛴다. 기존 복합 인덱스 그대로 쓴다.
    const lowerBound = now - SEAT_NOTIFY_SWEEP_WINDOW_MS;
    let processed = 0;
    let skippedSent = 0;
    let lastDoc = null;
    for (let page = 0; page < SEAT_NOTIFY_SWEEP_MAX_PAGES; page += 1) {
      let snap;
      try {
        let q = db
          .collection("layout_notifications")
          .where("type", "==", "seat_assigned")
          .where("acknowledged", "==", false)
          .where("notifyAt", ">=", lowerBound)
          .where("notifyAt", "<=", now)
          .orderBy("notifyAt")
          .limit(SEAT_NOTIFY_SWEEP_LIMIT);
        if (lastDoc) q = q.startAfter(lastDoc);
        snap = await q.get();
      } catch (e) {
        console.error("[sendDueLayoutSeatNotifications] query failed", e);
        break;
      }
      if (snap.empty) break;
      for (const docSnap of snap.docs) {
        const uid = docSnap.id;
        const data = docSnap.data() || {};
        if (String(data.fcmSeatNotifyDedupKey || "") === buildDedupKey(uid, data)) {
          skippedSent += 1;
          continue;
        }
        try {
          await sendSeatAssignedNotificationIfDue(uid, docSnap.ref, data);
          processed += 1;
        } catch (e) {
          console.error("[sendDueLayoutSeatNotifications] failed", uid, e);
        }
      }
      lastDoc = snap.docs[snap.docs.length - 1];
      if (snap.size < SEAT_NOTIFY_SWEEP_LIMIT) break;
    }
    if (processed || skippedSent) {
      console.info("[sendDueLayoutSeatNotifications] processed", processed, "already sent", skippedSent);
    }
  }
);

/* =====================================================================
 * 교대(스왑) 확정 대기 — global_seats.incomingPerson 이 확정된 지 10분(SEAT_SWAP_SETTLE_MS)
 * 지나면 실제로 교체를 마무리한다. 클라이언트(assignSelectedWaitingToSeat)는 좌석이 이미
 * 점유돼 있으면 실제 person 은 안 건드리고 incomingPerson/incomingAt 으로만 "예약"해 둔다
 * (0~10분 사이에 문제 있으면 더블클릭으로 취소 — cancelIncomingSeatSwap). 아무 조치가 없으면
 * 이 스케줄러가 1분마다 훑어서, 10분이 지난 예약 건을 실제 occupant 교체로 확정하고 기존
 * occupant를 대기열로 돌려보낸다.
 * ===================================================================== */
const SEAT_SWAP_SETTLE_MS = 10 * 60 * 1000;
const SERVER_HEARTBEAT_DOC = "layout_shared/serverHeartbeat";
const INCOMING_SWAP_FINALIZE_LIMIT = 100;

/**
 * uid 없는(계정 없이 수동 추가된) 사람을 위한 대기 문서 id — 이름 기반으로 결정적이어야
 * 한다. 매번 랜덤 id를 쓰면 같은 사람이 배치→교체를 반복할 때마다 예전 대기 문서가
 * 안 지워진 채 계속 쌓여, 실제로는 이미 다른 자리에 앉아 있는데도 대기 목록에 유령처럼
 * 계속 남아 보이는 원인이 됐다.
 */
function manualWaitingIdForName(name = "") {
  const safe = String(name || "")
    .trim()
    .replace(/[/\s]+/g, "_")
    .slice(0, 120);
  return `w_manual_${safe || "unnamed"}`;
}

/** 이 사람이 이 좌석 말고 다른 좌석에도 이미 앉아 있는지 — 대기로 되돌릴지 판단용 */
async function personHasOtherOccupiedSeat(tournamentId, excludeSeatPath, person) {
  const exclude = new Set((Array.isArray(excludeSeatPath) ? excludeSeatPath : [excludeSeatPath]).filter(Boolean));
  const uid = String(person.uid || "").trim();
  const email = String(person.email || "").trim().toLowerCase();
  const name = String(person.name || "").trim();
  if (!uid && !email && !name) return false;

  let snap;
  try {
    snap = await db
      .collection(`tournaments/${tournamentId}/global_seats`)
      .where("status", "==", "occupied")
      .get();
  } catch (e) {
    console.warn("[finalizeIncomingSeatSwaps] personHasOtherOccupiedSeat query failed", e);
    return false;
  }
  return snap.docs.some((d) => {
    if (exclude.has(d.ref.path)) return false;
    const data = d.data() || {};
    const dUid = String(data.personUid || "").trim();
    const dEmail = String(data.personEmail || "").trim().toLowerCase();
    const dName = String(data.person || "").trim();
    if (uid && dUid) return dUid === uid;
    if (email && dEmail) return dEmail === email;
    return !uid && !dUid && !!name && dName === name;
  });
}

async function finalizeOneIncomingSwap(seatDocSnap) {
  const seatRef = seatDocSnap.ref;
  const tournamentRef = seatRef.parent.parent;
  const tournamentId = tournamentRef ? tournamentRef.id : "";
  if (!tournamentId) return;

  // 트랜잭션 전에 "다른 좌석에도 있는지"부터 확인(트랜잭션 안에서는 쿼리 불가) — 약간의
  // 레이스는 감수한다(대기 목록 쪽 기존 heal 로직들과 동일한 전제).
  const data = seatDocSnap.data() || {};
  const prevName = String(data.person || "").trim();
  const prevUid = String(data.personUid || "").trim();
  const prevEmail = String(data.personEmail || "").trim();
  const prevHasOtherSeat =
    prevName && prevName !== "비어있음"
      ? await personHasOtherOccupiedSeat(tournamentId, seatRef.path, {
          uid: prevUid,
          email: prevEmail,
          name: prevName
        })
      : false;

  await db.runTransaction(async (tx) => {
    const freshSnap = await tx.get(seatRef);
    if (!freshSnap.exists) return;
    const fresh = freshSnap.data() || {};
    // 쿼리~트랜잭션 사이에 기존 점유자가 바뀌었으면(강제 퇴근·즉시 교체 등) 위에서 구한
    // prev* 값이 틀리다 — 이번엔 건너뛰고 다음 분 실행이 최신 데이터로 다시 처리하게 한다.
    if (
      String(fresh.person || "").trim() !== prevName ||
      String(fresh.personUid || "").trim() !== prevUid ||
      String(fresh.personEmail || "").trim() !== prevEmail
    ) {
      console.info("[finalizeIncomingSeatSwaps] occupant changed, retry next run", seatRef.path);
      return;
    }
    const incomingName = String(fresh.incomingPerson || "").trim();
    if (!incomingName) return; // 이미 취소됐거나 다른 실행에서 처리됨
    const incomingAtMs = toMillis(fresh.incomingAt);
    if (!incomingAtMs || Date.now() - incomingAtMs < SEAT_SWAP_SETTLE_MS) return; // 레이스 방지

    const incomingUid = String(fresh.incomingPersonUid || "").trim();
    const incomingEmail = String(fresh.incomingPersonEmail || "").trim();
    // 실제 교대 시각 = 배치확인(incomingAt) + 10분. 1분 주기 크론이 늦게 돌아도(최대 ~1분+콜드스타트)
    // 새 딜러 착석·이전 딜러 대기 시작 시각이 밀리지 않게 이 값을 쓴다 — 클라이언트 화면도
    // 같은 시각으로 미리 계산해 보여주므로 확정 순간 시간이 튀지 않는다.
    const now = Math.min(Date.now(), incomingAtMs + SEAT_SWAP_SETTLE_MS);

    // ── 밀어내기 교대(로테이션 체인) ──────────────────────────────────────────────
    // 배치확인 때 클라이언트가 이 좌석에 rotationChain(뒤로 밀릴 좌석 순서)을 남겼으면, 이 좌석의
    // 기존 점유자는 대기로 가지 않고 다음 좌석으로, 그 좌석 점유자는 그다음으로… 밀리고, 끝에서
    // 밀려난 사람만 대기(휴식)로 간다. 빈 좌석을 만나면 거기서 멈춘다. 모든 이동을 이 트랜잭션
    // 하나로 처리해 좌석별 확정 순서가 꼬여 사람이 대기로 잘못 빠지는 일이 없게 한다.
    // 계획은 "지금 이 예약"(incomingAt·incomingPerson 이 같은)에만 적용한다 — 취소·비우기 등으로
    // 남은 예전 계획이 다음 교대에 잘못 붙지 않게.
    const rc = fresh.rotationChain && typeof fresh.rotationChain === "object" ? fresh.rotationChain : null;
    const rcMatches =
      !!rc &&
      Number(rc.forIncomingAt) === incomingAtMs &&
      String(rc.forIncomingName || "").trim() === incomingName;
    const chainSeatDefs =
      rcMatches &&
      Array.isArray(rc.seats)
        ? rc.seats
            .map((x) => ({
              path: String((x && x.path) || "").trim(),
              seatId: String((x && x.seatId) || "").trim()
            }))
            .filter((x) => x.path.startsWith(`tournaments/${tournamentId}/global_seats/`) && x.path !== seatRef.path)
            .slice(0, 30)
        : [];
    const useChain = chainSeatDefs.length > 0 && !!prevName && prevName !== "비어있음";
    const chainSeatWrites = [];
    const chainMoved = [];
    let chainRest = null;
    if (useChain) {
      const chainSnaps = await Promise.all(chainSeatDefs.map((x) => tx.get(db.doc(x.path))));
      let carry = {name: prevName, uid: prevUid, email: prevEmail};
      for (let ci = 0; ci < chainSnaps.length; ci += 1) {
        const snap = chainSnaps[ci];
        if (!carry) break;
        if (!snap.exists) break; // 좌석이 삭제됐으면 거기서 끝 → 남은 사람은 휴식
        const d = snap.data() || {};
        // 그 좌석에 따로 교대 예약이 걸려 있으면 덮어쓰지 않고 거기서 끝낸다
        if (String(d.incomingPerson || "").trim()) break;
        // 비상/Break 표시 중인 좌석은 밀어 넣지 않는다(클라이언트 rotation-chain.js 와 같은 규칙)
        if (normAlertKind(d)) break;
        const occName = String(d.person || "").trim();
        const occEmpty = !occName || occName === "비어있음";
        const hist = Array.isArray(d.seatHistory) ? d.seatHistory.filter(Boolean) : [];
        if (!occEmpty) {
          hist.push({
            person: occName,
            personUid: String(d.personUid || "").trim(),
            personEmail: String(d.personEmail || "").trim(),
            seatedAt: Number(d.seatedAt) || now,
            leftAt: now,
            reason: "replace"
          });
        }
        chainSeatWrites.push({
          ref: snap.ref,
          data: {
            person: carry.name,
            personUid: carry.uid,
            personEmail: carry.email,
            seatedAt: now,
            status: "occupied",
            // 이동은 5분 공개 알림으로 이미 알렸다 — 확정 후 다시 강조/알림하지 않게 정착 상태로
            instantConfirm: true,
            seatHistory: hist.length <= 40 ? hist : hist.slice(hist.length - 40),
            updatedAt: now
          }
        });
        chainMoved.push({
          ...carry,
          seatId: chainSeatDefs[ci].seatId || String(d.seatId || snap.id || "").trim(),
          seatLabel: String(d.label || d.no || "").trim(),
          eventId: String(d.currentEventId || d.mappedEventId || "").trim(),
          boxId: String(d.boxId || "").trim()
        });
        carry = occEmpty ? null : {
          name: occName,
          uid: String(d.personUid || "").trim(),
          email: String(d.personEmail || "").trim()
        };
      }
      chainRest = carry;
    }
    // 끝에서 밀려난 사람이 다른 좌석에도 앉아 있으면 대기로 보내지 않는다(일반 교대와 같은 판단).
    // 쿼리는 트랜잭션 밖 읽기라 약간의 레이스는 위 prevHasOtherSeat 와 같은 전제로 감수한다.
    // (트랜잭션은 읽기를 쓰기보다 먼저 해야 하므로 쓰기 전에 확인한다)
    // 이번 교대로 덮어쓰는 좌석(머리 + 체인 이동 좌석)은 "다른 좌석"으로 치지 않는다.
    // 같은 사람이 체인 안 다른 좌석으로 이미 옮겨 앉았으면(한 사람이 두 좌석에 있던 경우) 그것도 좌석이 있는 것.
    const samePerson = (x, y) =>
      (x.uid && y.uid) ? x.uid === y.uid : (!x.uid && !y.uid && !!x.name && x.name === y.name);
    const chainRestHasOtherSeat = chainRest
      ? chainMoved.some((m) => samePerson(m, chainRest)) ||
        (await personHasOtherOccupiedSeat(
          tournamentId,
          [seatRef.path, ...chainSeatWrites.map((w) => w.ref.path)],
          chainRest
        ))
      : false;
    // 이동한 사람의 알림 문서 — 배치확인 때 미리 보낸 "이동" 알림의 좌석과 실제 도착 좌석이
    // 다르면(그사이 좌석 상태가 바뀐 경우) 새로 알린다. (트랜잭션은 읽기를 쓰기보다 먼저 해야 한다)
    const movedNotifySnaps = await Promise.all(
      chainMoved.map((m) => (m.uid ? tx.get(db.doc(`layout_notifications/${m.uid}`)) : Promise.resolve(null)))
    );
    // 좌석에서 나가는 사람이 이미 퇴근했으면(교대 예약 중 본인이 퇴근하기를 누른 경우 등) 대기로
    // 되살리지 않는다 — 예전엔 대기 행을 만들고 출석을 "waiting"으로 덮어써, 퇴근했는데 BLOCK·근무 중으로
    // 남았다(2026-12-12 R1 최승현). (트랜잭션은 읽기를 쓰기보다 먼저 해야 한다)
    const readCheckedOut = async (uid) => {
      if (!uid) return false;
      const snap = await tx.get(db.doc(`dealer_attendance/${tournamentId}__${uid}`));
      return snap.exists && String(snap.get("status") || "").trim() === "checked_out";
    };
    const prevCheckedOut = !useChain && prevName && prevName !== "비어있음" ? await readCheckedOut(prevUid) : false;
    const chainRestCheckedOut = chainRest && !chainRestHasOtherSeat ? await readCheckedOut(chainRest.uid) : false;

    // 클라이언트(seat-history.js)와 동일한 형태로 "교체" 이력을 남긴다 — 배치 이력 보기에
    // 스왑이 빠지지 않게.
    const seatHistory = Array.isArray(fresh.seatHistory) ? fresh.seatHistory.filter(Boolean) : [];
    if (prevName && prevName !== "비어있음") {
      seatHistory.push({
        person: prevName,
        personUid: prevUid,
        personEmail: prevEmail,
        seatedAt: Number(fresh.seatedAt) || now,
        leftAt: now,
        reason: "replace"
      });
    }
    const cappedHistory = seatHistory.length <= 40 ? seatHistory : seatHistory.slice(seatHistory.length - 40);

    tx.set(
      seatRef,
      {
        person: incomingName,
        personUid: incomingUid,
        personEmail: incomingEmail,
        // 실제로 자리를 넘겨받는 지금(finalize 시점)부터 새로 시작 — incomingAt(배치확인
        // 누른 시점)을 쓰면 그 10분 동안 실제로는 기존 점유자가 앉아 있었는데도 새
        // 사람의 착석 시간이 이미 10분 지난 것처럼 보였다.
        seatedAt: now,
        status: "occupied",
        // seatedAt을 지금 시점으로 새로 찍기 때문에, 이 플래그를 안 켜두면 0~10분 "방금
        // 확정됨" 강조(흰색/블링크)가 여기서 또 한 번(스왑 예약 10분 + 확정 후 10분,
        // 총 20분) 새로 시작돼버린다. 이미 5~10분 예약 구간을 다 거치고 지금 막 확정된
        // 것이므로 더 보여줄 예약/강조 구간이 없다 — 즉시확인과 동일하게 바로 정착으로 본다.
        instantConfirm: true,
        incomingPerson: FieldValue.delete(),
        incomingPersonUid: FieldValue.delete(),
        incomingPersonEmail: FieldValue.delete(),
        incomingAt: FieldValue.delete(),
        rotationChain: FieldValue.delete(),
        // 체인 즉시확인을 화면이 확정 못 해 서버가 대신 확정한 경우 — TV "다음 교대"에 5분 동안
        // "지금"으로 보여줄 기록(클라이언트 finalizeChainImmediately 와 같은 형태, tv-mode.js 가 읽음)
        ...(rcMatches && rc.immediate === true
          ? (useChain && chainMoved.length
              ? {
                  instantChain: {
                    at: now,
                    chainId: String(rc.chainId || ""),
                    start: incomingName,
                    seatIds: [String(fresh.seatId || seatRef.id), ...chainMoved.map((m) => String(m.seatId || ""))].filter(Boolean),
                    rest: chainRest && !chainRestHasOtherSeat ? String(chainRest.name || "") : ""
                  }
                }
              : {instantConfirmAt: now})
          : {}),
        seatHistory: cappedHistory,
        updatedAt: now
      },
      {merge: true}
    );

    if (useChain) {
      for (const w of chainSeatWrites) tx.set(w.ref, w.data, {merge: true});
      chainMoved.forEach((m, i) => {
        if (!m.uid) return;
        tx.set(
          db.doc(`dealer_attendance/${tournamentId}__${m.uid}`),
          {uid: m.uid, email: m.email, name: m.name, tournamentId, status: "assigned", statusChangedAt: now, updatedAt: now},
          {merge: true}
        );
        const cur = movedNotifySnaps[i] && movedNotifySnaps[i].exists ? movedNotifySnaps[i].data() || {} : {};
        const alreadyToldThisSeat =
          String(cur.type || "") === "seat_assigned" && String(cur.seatId || "").trim() === m.seatId;
        if (!alreadyToldThisSeat) {
          tx.set(
            db.doc(`layout_notifications/${m.uid}`),
            {
              type: "seat_assigned",
              acknowledged: false,
              seatChanged: true,
              tournamentId,
              eventId: m.eventId,
              boxId: m.boxId,
              seatId: m.seatId,
              seatLabel: m.seatLabel,
              // merge 라 안 쓰면 이전 배치의 이동 주소(다른 카드·Box)가 남는다
              targetUrl: `./global-layout.html?${new URLSearchParams({tournamentId, eventId: m.eventId || "", boxId: m.boxId || ""})}`,
              createdAt: now,
              notifyAt: now,
              supersededAt: now,
              fcmSeatNotifyDedupKey: "",
              fcmSeatNotifySending: "",
              updatedAt: now
            },
            {merge: true}
          );
        }
      });
      if (chainRest && chainRestHasOtherSeat) {
        console.info("[finalizeIncomingSeatSwaps] rotation chain rest has another seat, not queued", chainRest.name);
      } else if (chainRest && chainRestCheckedOut) {
        console.info("[finalizeIncomingSeatSwaps] rotation chain rest already checked out, not queued", chainRest.name);
      } else if (chainRest) {
        // 끝에서 밀려난 사람 → 대기(휴식)
        const restDocId = chainRest.uid ? `w_${chainRest.uid}` : manualWaitingIdForName(chainRest.name);
        tx.set(
          db.doc(`tournaments/${tournamentId}/global_waiting/${restDocId}`),
          {
            id: restDocId,
            uid: chainRest.uid,
            email: chainRest.email,
            name: chainRest.name,
            tournamentId,
            joinedAt: now,
            createdAt: now,
            carryOverConfirmAt: null,
            source: "rotation_chain_rest",
            // Seat 에서 나온 사람은 근무 중 — 숨어 있던 예전 출근 행의 "근무 전" 표시가 merge 로 살아남지 않게
            preShift: false,
            preShiftAt: null
          },
          {merge: true}
        );
        if (chainRest.uid) {
          tx.set(
            db.doc(`dealer_attendance/${tournamentId}__${chainRest.uid}`),
            {uid: chainRest.uid, email: chainRest.email, name: chainRest.name, tournamentId, status: "waiting", statusChangedAt: now, updatedAt: now},
            {merge: true}
          );
          tx.set(
            db.doc(`layout_notifications/${chainRest.uid}`),
            {type: "seat_cleared", acknowledged: true, updatedAt: now},
            {merge: true}
          );
        }
      }
      console.info("[finalizeIncomingSeatSwaps] rotation chain", seatRef.path, "moved", chainMoved.length, "rest", chainRest ? chainRest.name : "-");
    }

    if (incomingUid) {
      tx.set(
        db.doc(`dealer_attendance/${tournamentId}__${incomingUid}`),
        {
          uid: incomingUid,
          email: incomingEmail,
          name: incomingName,
          tournamentId,
          status: "assigned",
          statusChangedAt: now,
          updatedAt: now
        },
        {merge: true}
      );
    }

    if (prevCheckedOut) {
      console.info("[finalizeIncomingSeatSwaps] outgoing already checked out, not queued", prevName);
    } else if (!useChain && prevName && prevName !== "비어있음") {
      if (!prevHasOtherSeat) {
        const waitingDocId = prevUid ? `w_${prevUid}` : manualWaitingIdForName(prevName);
        tx.set(
          db.doc(`tournaments/${tournamentId}/global_waiting/${waitingDocId}`),
          {
            id: waitingDocId,
            uid: prevUid,
            email: prevEmail,
            name: prevName,
            tournamentId,
            joinedAt: now,
            createdAt: now,
            // 클라이언트 rebuildWaitingAfterSeatToWait 와 같이 항상 비운다 — merge 쓰기라 예전 예약
            // 취소 때 실린 값이 남아 다음 배치의 incomingAt/notifyAt 으로 잘못 이어붙었다.
            carryOverConfirmAt: null,
            source: "seat_swap_finalized",
            // Seat 에서 나온 사람은 근무 중 — 숨어 있던 예전 출근 행의 "근무 전" 표시가 merge 로 살아남지 않게
            preShift: false,
            preShiftAt: null
          },
          {merge: true}
        );
      }

      if (prevUid) {
        tx.set(
          db.doc(`dealer_attendance/${tournamentId}__${prevUid}`),
          {
            uid: prevUid,
            email: prevEmail,
            name: prevName,
            tournamentId,
            status: prevHasOtherSeat ? "assigned" : "waiting",
            statusChangedAt: now,
            updatedAt: now
          },
          {merge: true}
        );

        if (!prevHasOtherSeat) {
          tx.set(
            db.doc(`layout_notifications/${prevUid}`),
            {type: "seat_cleared", acknowledged: true, updatedAt: now},
            {merge: true}
          );
        }
      }
    }
  });
}

exports.finalizeIncomingSeatSwaps = onSchedule(
  {
    schedule: "* * * * *",
    timeZone: "Asia/Seoul",
    region: "asia-northeast3",
    // 1분 크론이라 원래도 0~59초 오차는 있지만, scale-to-zero면 오랜만에 도는 실행마다
    // 콜드스타트가 몇 초~몇십 초 더 얹혀 "10분이 아니라 11분"처럼 보였다 — 인스턴스를
    // 항상 하나 띄워둬서 그 콜드스타트 지연만 없앤다(월 약간의 고정 비용 발생, 사용자 확인함).
    minInstances: 1
  },
  async () => {
    // 생존 신호 — 관리자 화면(swap-stall-banner.js)이 이 값이 3분 넘게 안 바뀌면 "서버 응답 없음" 경고
    try {
      await db.doc(SERVER_HEARTBEAT_DOC).set({finalizeSwapsAt: Date.now()}, {merge: true});
    } catch (e) {
      console.warn("[finalizeIncomingSeatSwaps] heartbeat write failed", e?.message || e);
    }
    const cutoff = Date.now() - SEAT_SWAP_SETTLE_MS;
    let snap;
    try {
      snap = await db
        .collectionGroup("global_seats")
        .where("incomingAt", "<=", cutoff)
        .limit(INCOMING_SWAP_FINALIZE_LIMIT)
        .get();
    } catch (e) {
      console.error("[finalizeIncomingSeatSwaps] query failed", e);
      return;
    }
    if (snap.empty) return;

    for (const docSnap of snap.docs) {
      try {
        await finalizeOneIncomingSwap(docSnap);
      } catch (e) {
        console.error("[finalizeIncomingSeatSwaps] failed", docSnap.ref.path, e);
      }
    }
    console.info("[finalizeIncomingSeatSwaps] processed", snap.size);
  }
);

/* =====================================================================
 * 좌석 상태 표시(비상 / Break) → 운영자 전원 FCM — functions/seat-alert.js
 * ===================================================================== */
// app_config.js ADMIN_EMAILS 와 동기화 — 시스템 admin 은 모든 대회 알림을 받는다
const SYSTEM_ADMIN_EMAILS = ["sunyeon9501@gmail.com"];
exports.notifyGlobalSeatAlert = buildSeatAlertNotifier({db, messaging, SYSTEM_ADMIN_EMAILS}).notifyGlobalSeatAlert;

/** 매일 새벽 출퇴근 로그 정리 — functions/attendance-log-prune.js */
const {buildAttendanceLogPrune} = require("./attendance-log-prune");
exports.pruneDealerAttendanceLogs = buildAttendanceLogPrune({db}).pruneDealerAttendanceLogs;

/* =====================================================================
 * 출퇴근 시각 서버 검증 — 근무자 본인이 쓴 출근 문서·로그·대기 행의 시각을 서버 시각 기준으로
 * 검증하고, 과거로 당긴 조작은 되돌린다 (functions/attendance-guard.js 참고).
 * ===================================================================== */
const {buildAttendanceGuards} = require("./attendance-guard");
const attendanceGuards = buildAttendanceGuards({region: "asia-northeast3", systemAdminEmails: SYSTEM_ADMIN_EMAILS});
exports.guardDealerAttendance = attendanceGuards.guardDealerAttendance;
exports.guardGlobalWaitingTimes = attendanceGuards.guardGlobalWaitingTimes;
exports.guardAttendanceLogCreate = attendanceGuards.guardAttendanceLogCreate;

/** 운영자 → 딜러 호출 푸시 — functions/dealer-call.js */
const {buildDealerCallNotifier} = require("./dealer-call");
exports.notifyDealerCall = buildDealerCallNotifier({db, messaging}).notifyDealerCall;

/** TOPIC 공지 번역 — functions/topic-translate.js */
const {buildTopicTranslator} = require("./topic-translate");
exports.translateTournamentTopic = buildTopicTranslator({}).translateTournamentTopic;

/* =====================================================================
 * 대기 순번 임박 알림 — 대기 2번째 안에 들면 근무자에게 한 번 푸시 (functions/queue-turn.js)
 * ===================================================================== */
const {buildQueueTurnNotifier} = require("./queue-turn");
exports.notifyWaitingQueueTurn = buildQueueTurnNotifier({
  db,
  messaging,
  region: "asia-northeast3",
  pushText: PUSH_TEXT,
  pushLangOf,
  resolveTargetUrlForPush,
  appTitle: PUSH_APP_TITLE
});

/* =====================================================================
 * 변경 기록 (누가 · 언제 · 무엇을) — functions/ops-audit.js, 화면은 통합 배치도「기록」
 * ===================================================================== */
const {buildOpsAuditTriggers} = require("./ops-audit");
const opsAuditTriggers = buildOpsAuditTriggers({region: "asia-northeast3"});
exports.auditGlobalSeats = opsAuditTriggers.auditGlobalSeats;
exports.auditGlobalWaiting = opsAuditTriggers.auditGlobalWaiting;
exports.auditDealerAttendance = opsAuditTriggers.auditDealerAttendance;
