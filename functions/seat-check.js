/**
 * QR 착석 확인 (서버) — 근무자가 테이블의 QR 을 찍으면 seat-check.html 이 이 함수를 부른다.
 *
 * 근무자는 global_seats 를 직접 쓸 수 없으므로(firestore.rules) 서버가 확인해서 기록한다:
 *   - 찍은 사람이 지금 그 Seat 에 교대로 들어올 사람(incomingPersonUid)이면 → 그 교대(incomingAt)에 대한 확인
 *   - 지금 앉아 있는 사람(personUid)이면 → 그 배치(seatedAt)에 대한 확인
 *   - 둘 다 아니면 기록하지 않고 not_assigned (남의 자리를 대신 찍어 줄 수 없게)
 * QR 에는 Seat 문서 경로 대신 seatId 를 넣는다 — Seat 를 다른 카드로 옮기면 문서 ID 는 바뀌어도 seatId 는 그대로라
 * 인쇄한 QR 을 다시 뽑지 않아도 된다.
 * 기록: tournaments/{tid}/seat_checks/{seatId} = { uid, name, at, forAt, kind, seatId, seatDocId, label }
 *   forAt/kind 로 "어느 배치에 대한 확인인지"를 남겨, 사람이 바뀌거나 같은 사람이 나중에 다시 앉으면
 *   예전 확인이 저절로 무효가 된다 (화면 판정: js/shared/seat-check-status.js).
 * Seat 문서 자체는 건드리지 않는다 — 실시간 병합·되돌리기·변경 기록 트리거와 섞이지 않게.
 */
const {onCall, HttpsError} = require("firebase-functions/v2/https");

const norm = (v) => String(v || "").trim();

function isValidId(id) {
  return !!id && id.length <= 300 && !id.includes("/") && id !== "." && id !== ".." && !/^__.*__$/.test(id);
}

function toMillis(v) {
  if (!v) return 0;
  if (typeof v === "number") return v;
  if (typeof v.toMillis === "function") return v.toMillis();
  if (typeof v === "object" && Number.isFinite(v.seconds)) return v.seconds * 1000 + Math.floor((v.nanoseconds || 0) / 1e6);
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * seatId 로 Seat 문서 찾기 — 같은 seatId 문서가 여럿이면(카드 이동 중 잔재) 찍은 본인이 배정된 쪽 →
 * 사람이 있는 쪽 → 아무거나. (예전엔 사람 있는 쪽만 골라, 본인이 다른 문서에 교대로 들어올 사람이면
 * not_assigned 로 거절될 수 있었다)
 */
async function findSeatRef(db, tid, sid, uid = "") {
  const snap = await db.collection(`tournaments/${tid}/global_seats`).where("seatId", "==", sid).get();
  const docs = snap.docs || [];
  if (docs.length) {
    const mine = uid ? docs.find((d) => {
      const x = d.data() || {};
      return norm(x.incomingPersonUid) === uid || norm(x.personUid) === uid;
    }) : null;
    const withPerson = docs.find((d) => {
      const x = d.data() || {};
      return norm(x.incomingPersonUid) || (norm(x.personUid) && norm(x.person) !== "비어있음");
    });
    return (mine || withPerson || docs[0]).ref;
  }
  // 예전 형식(QR 에 문서 ID) 대비
  const direct = db.doc(`tournaments/${tid}/global_seats/${sid}`);
  const d = await direct.get();
  return d.exists ? direct : null;
}

/** 테스트에서도 그대로 부르는 본체 — 결과 객체를 돌려준다(근무자 화면이 그대로 안내) */
async function seatCheckIn(db, {uid, tournamentId, seatId, now = Date.now()}) {
  const tid = norm(tournamentId);
  const sid = norm(seatId);
  if (!uid) return {ok: false, reason: "unauthenticated"};
  if (!isValidId(tid) || !isValidId(sid)) return {ok: false, reason: "bad_request"};

  const seatRef = await findSeatRef(db, tid, sid, uid);
  if (!seatRef) return {ok: false, reason: "seat_not_found"};

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(seatRef);
    if (!snap.exists) return {ok: false, reason: "seat_not_found"};
    const seat = snap.data() || {};
    const label = norm(seat.label) || norm(seat.no) || sid;

    let kind = "";
    let forAt = 0;
    let name = "";
    if (norm(seat.incomingPersonUid) === uid && norm(seat.incomingPerson)) {
      kind = "incoming";
      forAt = toMillis(seat.incomingAt);
      name = norm(seat.incomingPerson);
    } else if (norm(seat.personUid) === uid && norm(seat.person) && norm(seat.person) !== "비어있음") {
      kind = "person";
      forAt = toMillis(seat.seatedAt);
      name = norm(seat.person);
    }
    if (!kind) return {ok: false, reason: "not_assigned", label};

    const key = norm(seat.seatId) || sid;
    tx.set(db.doc(`tournaments/${tid}/seat_checks/${key}`), {
      uid,
      name,
      at: now,
      forAt,
      kind,
      seatId: key,
      seatDocId: seatRef.id,
      label,
      tournamentId: tid
    });
    return {ok: true, label, name, kind, at: now};
  });
}

function buildSeatCheck({db, region}) {
  const seatCheckInCallable = onCall({region}, async (request) => {
    const uid = norm(request.auth?.uid);
    if (!uid) throw new HttpsError("unauthenticated", "로그인이 필요합니다");
    const data = request.data || {};
    return seatCheckIn(db, {uid, tournamentId: data.tournamentId, seatId: data.seatId});
  });
  return {seatCheckIn: seatCheckInCallable};
}

module.exports = {buildSeatCheck, seatCheckIn};
