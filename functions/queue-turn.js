/**
 * 대기 순번 임박 알림 — 대기 순서 2번째 안에 든 근무자에게 "곧 배치될 수 있어요" 푸시를
 * 대기 한 번(진입 시각 기준)에 한 번만 보낸다.
 *
 * 순서는 화면(js/global-layout/waiting.js partitionWaitingForMobileDisplay → TV 「대기 순서」)과 같은 규칙:
 *   - 그 대회 행, "근무 전"(preShift)·BLOCK 제외, Seat 에 앉았거나 교대 예약된 사람 제외, 퇴근자 제외
 *   - 표시 시작 시각(진입 시각 + BLOCK 누적, 미래면 진입 시각) 오래된 순, 같으면 id 순
 * 화면은 출석 기록에서 합친 행도 쓰지만, 그런 행은 heal 이 곧 global_waiting 행으로 만든다.
 *
 * 막 대기에 들어온 사람(대기 MIN_WAIT_MS 미만)에겐 보내지 않는다 — 줄이 짧을 때 Seat 에서
 * 나오자마자 "곧 배치" 알림이 가는 걸 막는다. 이후 대기 목록이 바뀔 때 다시 판단한다.
 */
const {FieldValue} = require("firebase-admin/firestore");
const {userPushTokens, sendToUserDevices} = require("./push-common");
const {onDocumentWritten} = require("firebase-functions/v2/firestore");

const NOTIFY_POSITIONS = 2;
const MIN_WAIT_MS = 3 * 60 * 1000;
const ORDER_FIELDS = [
  "uid", "name", "tournamentId", "joinedAt", "createdAt", "joinedAtServer", "addedAt", "carryStartedAt",
  "blockChecked", "blockCheckedAt", "blockAccumulatedMs", "preShift"
];

function toMs(v) {
  if (v == null) return 0;
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? v : 0;
  if (typeof v.toMillis === "function") return v.toMillis();
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function joinMs(row) {
  for (const k of ["joinedAt", "createdAt", "joinedAtServer", "addedAt", "carryStartedAt"]) {
    const ms = toMs(row[k]);
    if (ms > 0) return ms;
  }
  return 0;
}

/** waiting.js getWaitingDisplayStartMs 와 같은 계산 (BLOCK 행은 이미 제외돼 있음) */
function displayStartMs(row, now) {
  const anchor = joinMs(row) || now;
  const acc = toMs(row.blockAccumulatedMs);
  if (acc <= 0) return anchor;
  const shifted = anchor + acc;
  return shifted > now ? anchor : shifted;
}

const norm = (v) => String(v || "").trim();
const isEmptyName = (n) => !n || n === "비어있음";

/**
 * 순수 함수 — rows: [{id, ...data}], seats: [{...data}], checkedOutUids: Set
 * 반환: 화면과 같은 순서의 대기 행 배열
 */
function computeQueueOrder(rows = [], seats = [], tid = "", now = Date.now(), checkedOutUids = new Set()) {
  const seatedUids = new Set();
  const seatedNames = new Set();
  for (const s of seats) {
    const occ = norm(s.person);
    if (!isEmptyName(occ)) {
      if (norm(s.personUid)) seatedUids.add(norm(s.personUid));
      else seatedNames.add(occ);
    }
    const inc = norm(s.incomingPerson);
    if (!isEmptyName(inc)) {
      if (norm(s.incomingPersonUid)) seatedUids.add(norm(s.incomingPersonUid));
      else seatedNames.add(inc);
    }
  }
  const seen = new Set();
  return rows
    .filter((r) => {
      const t = norm(r.tournamentId);
      if (t && t !== tid) return false;
      if (r.preShift === true || r.blockChecked === true) return false;
      const uid = norm(r.uid);
      if (uid && (seatedUids.has(uid) || checkedOutUids.has(uid))) return false;
      if (!uid && seatedNames.has(norm(r.name))) return false;
      // 같은 사람 중복 행은 하나만 (화면 dedupe 와 같은 취지)
      const key = uid ? `u:${uid}` : `n:${norm(r.name)}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => {
      const d = displayStartMs(a, now) - displayStartMs(b, now);
      return d || String(a.id || "").localeCompare(String(b.id || ""));
    });
}

/** 순서에 영향 주는 필드가 바뀐 쓰기인지 (알림 키 기록 같은 자기 쓰기는 무시) */
function orderMayHaveChanged(before, after) {
  if (!before || !after) return true;
  return ORDER_FIELDS.some((k) => JSON.stringify(before[k] ?? null) !== JSON.stringify(after[k] ?? null));
}

function notifyKeyFor(row) {
  return `queue|${norm(row.uid)}|${joinMs(row)}`;
}

/** 지금 알림을 보내야 할 행 (순번 1부터) */
function pickRowsToNotify(order, now = Date.now()) {
  const out = [];
  order.slice(0, NOTIFY_POSITIONS).forEach((row, i) => {
    if (!norm(row.uid)) return;
    if (now - joinMs(row) < MIN_WAIT_MS) return;
    if (norm(row.queueTurnNotifyKey) === notifyKeyFor(row)) return;
    out.push({row, position: i + 1});
  });
  return out;
}

function buildQueueTurnNotifier({db, messaging, region, pushText, pushLangOf, resolveTargetUrlForPush, appTitle}) {
  return onDocumentWritten(
    {document: "tournaments/{tid}/global_waiting/{entryId}", region},
    async (event) => {
      const before = event.data?.before?.exists ? event.data.before.data() || {} : null;
      const after = event.data?.after?.exists ? event.data.after.data() || {} : null;
      if (!orderMayHaveChanged(before, after)) return;
      const tid = norm(event.params.tid);
      const now = Date.now();
      // 대회 삭제 중(또는 이미 지워짐) — 대기 줄이 하나씩 지워지며 순번이 당겨져도 "곧 배치" 푸시를 보내지 않는다
      if (!after) {
        const tSnap = await db.doc(`tournaments/${tid}`).get();
        if (!tSnap.exists || tSnap.get("purging") === true) return;
      }

      const [waitSnap, seatSnap] = await Promise.all([
        db.collection(`tournaments/${tid}/global_waiting`).get(),
        db.collection(`tournaments/${tid}/global_seats`).get()
      ]);
      const rows = waitSnap.docs.map((d) => ({id: d.id, ...(d.data() || {})}));
      const seats = seatSnap.docs.map((d) => d.data() || {});

      // 퇴근자 — 앞쪽 후보 몇 명만 출석 문서를 확인한다(읽기 절약). 퇴근자를 빼면 순번이 당겨지므로 반복.
      const checkedOut = new Set();
      let order = computeQueueOrder(rows, seats, tid, now, checkedOut);
      for (let pass = 0; pass < 3; pass += 1) {
        const head = order.slice(0, NOTIFY_POSITIONS).filter((r) => norm(r.uid) && !r._attChecked);
        if (!head.length) break;
        const snaps = await Promise.all(head.map((r) => db.doc(`dealer_attendance/${tid}__${norm(r.uid)}`).get()));
        let changed = false;
        snaps.forEach((s, i) => {
          head[i]._attChecked = true;
          if (s.exists && norm(s.data()?.status) === "checked_out") {
            checkedOut.add(norm(head[i].uid));
            changed = true;
          }
        });
        if (!changed) break;
        order = computeQueueOrder(rows, seats, tid, now, checkedOut);
      }

      for (const {row, position} of pickRowsToNotify(order, now)) {
        const ref = db.doc(`tournaments/${tid}/global_waiting/${row.id}`);
        const key = notifyKeyFor(row);
        let claimed = false;
        try {
          claimed = await db.runTransaction(async (tx) => {
            const snap = await tx.get(ref);
            if (!snap.exists) return false;
            const cur = snap.data() || {};
            if (norm(cur.queueTurnNotifyKey) === key || notifyKeyFor({...cur, id: row.id}) !== key) return false;
            if (cur.preShift === true || cur.blockChecked === true) return false;
            tx.set(ref, {queueTurnNotifyKey: key}, {merge: true});
            return true;
          });
        } catch (e) {
          console.error("[notifyWaitingQueueTurn] claim failed", row.id, e?.message || e);
          continue;
        }
        if (!claimed) continue;

        const uid = norm(row.uid);
        const userRef = db.doc(`users/${uid}`);
        const userSnap = await userRef.get();
        const userData = userSnap.exists ? userSnap.data() || {} : {};
        if (!userPushTokens(userData).length) continue;
        const lang = pushLangOf(userSnap);
        const targetUrl = resolveTargetUrlForPush(`./global-layout.html?tournamentId=${encodeURIComponent(tid)}`);
        const r = await sendToUserDevices(
          messaging,
          userRef,
          userData,
          {
            data: {
              title: appTitle,
              body: pushText[lang].queueTurn(position),
              targetUrl,
              appBadgeCount: "",
              dedupKey: key,
              notifyTag: `hanpit-queue-${uid}`,
              uid
            },
            android: {priority: "high"},
            apns: {headers: {"apns-priority": "10"}, payload: {aps: {contentAvailable: true}}},
            webpush: {fcmOptions: {link: targetUrl}, headers: {Urgency: "high", TTL: "600"}}
          },
          FieldValue
        );
        if (r.error) console.error("[notifyWaitingQueueTurn] FCM send failed", uid, String(r.error?.code || ""), r.error?.message || r.error);
        else console.info("[notifyWaitingQueueTurn] sent", tid, uid, position, `devices=${r.sent}/${r.tokens}`);
      }
    }
  );
}

module.exports = {
  buildQueueTurnNotifier,
  computeQueueOrder,
  pickRowsToNotify,
  orderMayHaveChanged,
  notifyKeyFor,
  MIN_WAIT_MS
};
