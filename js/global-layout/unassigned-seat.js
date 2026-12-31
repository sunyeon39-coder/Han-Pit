/**
 * 이벤트(카드) 미지정 Seat — 「Seat 배치」에서 칸을 눌러 처음 만든 Seat 은 회색 "미지정"으로 생긴다.
 * 나중에 배치 모드 「이벤트 지정」으로 클릭·끌어서 카드를 정한다 (seat-event-paint.js).
 *
 * Seat 문서 ID 가 `${eventId}__${boxId}__${seatId}` 라 빈 값을 쓸 수 없어, 정해 둔 자리표시 값을 쓴다.
 * - 배치도(layouts) 투영·껍데기 문서를 만들지 않는다 (fs-layout-projection.js)
 * - 사람을 앉힐 수 없다 (임시 배치·배치확인·교대 추천에서 빠짐)
 * (2026-12-31)
 */
export const UNASSIGNED_EVENT_ID = "unassigned";
export const UNASSIGNED_BOX_ID = "unassigned";

export function isUnassignedEventBox(eventId = "", boxId = "") {
  return String(eventId || "").trim() === UNASSIGNED_EVENT_ID || String(boxId || "").trim() === UNASSIGNED_BOX_ID;
}

export function isUnassignedSeat(seat = {}) {
  if (!seat || typeof seat !== "object") return false;
  return isUnassignedEventBox(seat.currentEventId || seat.mappedEventId || "", seat.boxId || "");
}

export const UNASSIGNED_SEAT_MESSAGE = "이벤트가 지정되지 않은 Seat 입니다. 「Seat 배치」에서 이벤트를 먼저 지정해 주세요.";
