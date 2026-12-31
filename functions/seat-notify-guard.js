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
 * 밀어내기 교대(로테이션 체인)로 다음 자리로 옮겨 갈 예정인가 — 옮겨 갈 자리에는 10분 확정 전까지
 * 앞사람이 앉아 있고 incomingPerson 도 비어 있어, 머리 Seat 의 rotationChain.movers 로만 알 수 있다.
 * (예전엔 이걸 몰라 공개 시점 5분에 not_on_seat 로 건너뛰고, 10분에 실제로 옮긴 뒤에야 알림이 나갔다 — 2026-12-31)
 * @param {object} cur        알림 문서 (chainHeadPath · chainForIncomingAt 은 화면이 체인 이동 알림에 남긴다)
 * @param {object|null} head  머리 Seat 문서 데이터
 */
function isPendingChainMover(uid, cur = {}, head = null) {
  if (!head || typeof head !== "object") return false;
  const rc = head.rotationChain;
  if (!rc || typeof rc !== "object") return false; // 교대 취소·확정으로 계획이 지워짐
  const incoming = String(head.incomingPerson || "").trim();
  if (!incoming || incoming === "비어있음") return false;
  const forAt = Number(cur.chainForIncomingAt) || 0;
  if (forAt && Number(rc.forIncomingAt) !== forAt) return false; // 다른(새) 교대 계획
  const u = String(uid || "").trim();
  const sid = String(cur.seatId || "").trim();
  return (Array.isArray(rc.movers) ? rc.movers : []).some(
    (m) => m && String(m.uid || "").trim() === u && String(m.toSeatId || "").trim() === sid
  );
}

/**
 * @param {string} uid
 * @param {object|null} cur      지금 layout_notifications/{uid} (트랜잭션에서 읽은 값)
 * @param {string} dedupKey      보내려는 배치의 키 (uid|createdAt|seatId)
 * @param {(cur: object) => string} keyOf  cur 의 키 계산
 * @param {object|null|undefined} seat  좌석 문서 데이터 — undefined 면 좌석 경로를 알 수 없음(옛 문서)
 * @param {object|null} [chainHead]  체인 이동 알림이면 머리 Seat 문서 데이터
 * @returns {string} "" 이면 보내도 됨, 아니면 건너뛰는 이유
 */
function seatNotifySkipReason(uid, cur, dedupKey, keyOf, seat, chainHead = null) {
  if (!cur) return "notify_doc_gone";
  if (String(cur.type || "").trim() !== "seat_assigned") return "cancelled";
  if (cur.acknowledged === true) return "acknowledged";
  if (keyOf(cur) !== dedupKey) return "superseded";
  if (seat === undefined) return "";
  if (!seat) return "seat_gone";
  const u = String(uid || "").trim();
  const onSeat = String(seat.personUid || "").trim() === u || String(seat.incomingPersonUid || "").trim() === u;
  if (onSeat) return "";
  return isPendingChainMover(u, cur, chainHead) ? "" : "not_on_seat";
}

/** 체인 이동 알림의 머리 Seat 문서 경로 — 대회 global_seats 아래 경로만 받는다 */
function chainHeadDocPath(cur = {}) {
  const p = String(cur.chainHeadPath || "").trim();
  const tid = String(cur.tournamentId || "").trim();
  if (!p || !tid) return "";
  const parts = p.split("/");
  if (parts.length !== 4 || parts[0] !== "tournaments" || parts[1] !== tid || parts[2] !== "global_seats" || !parts[3]) return "";
  return p;
}

module.exports = {buildSeatDocIdFromNotify, seatNotifyDocPath, seatNotifySkipReason, isPendingChainMover, chainHeadDocPath};
