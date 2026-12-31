/**
 * 배치 알림 — layout_notifications/{uid} 에 배치/취소가 기록되면 FCM 전송 (즉시 트리거 + notifyAt 지연분 스케줄러).
 * 자세한 규칙은 index.js 맨 위 설명 참고. (index.js 에서 분리)
 */
const {onDocumentWritten} = require("firebase-functions/v2/firestore");
const {onSchedule} = require("firebase-functions/v2/scheduler");
const {FieldValue} = require("firebase-admin/firestore");
const {seatNotifyDocPath, seatNotifySkipReason, chainHeadDocPath} = require("./seat-notify-guard");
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

/** 교대 예약 → 10분 뒤 확정 (finalizeIncomingSeatSwaps 와 같은 값) */
const SEAT_SWAP_SETTLE_MS = 10 * 60 * 1000;

function buildSeatNotifier({db, messaging}) {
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
        // 밀어내기 교대로 옮겨 갈 예정인 사람 — 머리 Seat 의 체인 계획까지 같이 읽는다
        const headPath = chainHeadDocPath(cur);
        const headSnap = headPath ? await tx.get(db.doc(headPath)) : null;
        const headData = headSnap && headSnap.exists ? headSnap.data() || {} : null;
        const skip = seatNotifySkipReason(uid, cur, dedupKey, (c) => buildDedupKey(uid, c), seatData, headData);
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
      // 알림을 켜지 않았거나(권한 없음) 토큰이 만료돼 지워진 사람 — 예전엔 기록 없이 넘어가 원인을 알 수 없었다
      console.info("[notifyLayoutSeatAssigned] no fcm token", uid, after.seatLabel || after.seatId || "");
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
      // 언제 실제로 나갔는지 (공개 시점 대비 늦었는지) 로그로 확인할 수 있게
      const lateSec = Math.round((Date.now() - notifyAtMs) / 1000);
      console.info("[notifyLayoutSeatAssigned] sent", uid, after.seatLabel || after.seatId || "", after.seatChanged === true ? "changed" : "", `late=${lateSec}s`);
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

  const notifyLayoutSeatAssigned = onDocumentWritten(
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
  const sendDueLayoutSeatNotifications = onSchedule(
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

  return {notifyLayoutSeatAssigned, sendDueLayoutSeatNotifications};
}

module.exports = {buildSeatNotifier, SEAT_SWAP_SETTLE_MS};
