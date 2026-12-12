/**
 * 배치 알림(FCM) 최종 확인 — 보내기 직전, 트랜잭션 안에서 다시 읽은 값으로 판단한다.
 * 관리자가 배치확인 후 취소(더블클릭·교대 취소·다른 사람으로 변경)했으면 그 배치 알림은
 * 절대 나가면 안 된다(2026-12-12 사용자 요구). 알림 문서만 보지 않고 좌석 문서에 그 사람이
 * 지금도 앉아 있거나(person) 들어올 예정(incomingPerson)인지까지 본다.
 */
function buildSeatDocIdFromNotify(n = {}) {
  const eventId = String(n.eventId || "").trim();
  const boxId = String(n.boxId || "").trim();
  const seatId = String(n.seatId || "").trim();
  if (!eventId || !boxId || !seatId) return "";
  return `${eventId}__${boxId}__${seatId}`;
}

function seatNotifyDocPath(n = {}) {
  const tid = String(n.tournamentId || "").trim();
  const id = buildSeatDocIdFromNotify(n);
  return tid && id ? `tournaments/${tid}/global_seats/${id}` : "";
}

/**
 * @param {string} uid
 * @param {object|null} cur      지금 layout_notifications/{uid} (트랜잭션에서 읽은 값)
 * @param {string} dedupKey      보내려는 배치의 키 (uid|createdAt|seatId)
 * @param {(cur: object) => string} keyOf  cur 의 키 계산
 * @param {object|null|undefined} seat  좌석 문서 데이터 — undefined 면 좌석 경로를 알 수 없음(옛 문서)
 * @returns {string} "" 이면 보내도 됨, 아니면 건너뛰는 이유
 */
function seatNotifySkipReason(uid, cur, dedupKey, keyOf, seat) {
  if (!cur) return "notify_doc_gone";
  if (String(cur.type || "").trim() !== "seat_assigned") return "cancelled";
  if (cur.acknowledged === true) return "acknowledged";
  if (keyOf(cur) !== dedupKey) return "superseded";
  if (seat === undefined) return "";
  if (!seat) return "seat_gone";
  const u = String(uid || "").trim();
  const onSeat = String(seat.personUid || "").trim() === u || String(seat.incomingPersonUid || "").trim() === u;
  return onSeat ? "" : "not_on_seat";
}

module.exports = {buildSeatDocIdFromNotify, seatNotifyDocPath, seatNotifySkipReason};
