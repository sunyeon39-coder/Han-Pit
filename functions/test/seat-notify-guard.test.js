/** 배치 알림 최종 확인 — 배치확인 후 취소됐으면 절대 보내지 않는다 */
const test = require("node:test");
const assert = require("node:assert/strict");
const {seatNotifyDocPath, seatNotifySkipReason} = require("../seat-notify-guard");

const keyOf = (c) => `u1|${c.createdAt}|${c.seatId}`;
const notif = {type: "seat_assigned", acknowledged: false, createdAt: 100, seatId: "seat_a", tournamentId: "R1", eventId: "2026-12-11~R1~1", boxId: "1"};
const KEY = keyOf(notif);

test("좌석 문서 경로 = 대회/global_seats/eventId__boxId__seatId", () => {
  assert.equal(seatNotifyDocPath(notif), "tournaments/R1/global_seats/2026-12-11~R1~1__1__seat_a");
  assert.equal(seatNotifyDocPath({seatId: "x"}), "");
});

test("교대 예약 중(들어올 사람)이면 보낸다", () => {
  assert.equal(seatNotifySkipReason("u1", notif, KEY, keyOf, {personUid: "u0", incomingPersonUid: "u1"}), "");
});

test("앉아 있으면 보낸다", () => {
  assert.equal(seatNotifySkipReason("u1", notif, KEY, keyOf, {personUid: "u1"}), "");
});

test("교대 취소로 좌석에서 빠졌으면 안 보낸다 (알림 문서가 아직 안 바뀐 순간이라도)", () => {
  assert.equal(seatNotifySkipReason("u1", notif, KEY, keyOf, {personUid: "u0", incomingPersonUid: ""}), "not_on_seat");
});

test("다른 사람으로 바뀌었으면 안 보낸다", () => {
  assert.equal(seatNotifySkipReason("u1", notif, KEY, keyOf, {personUid: "u0", incomingPersonUid: "u9"}), "not_on_seat");
});

test("알림 문서가 취소(seat_cleared)로 바뀌었으면 안 보낸다", () => {
  assert.equal(seatNotifySkipReason("u1", {...notif, type: "seat_cleared"}, KEY, keyOf, {personUid: "u1"}), "cancelled");
});

test("새 배치로 덮였으면 이전 배치는 안 보낸다", () => {
  assert.equal(seatNotifySkipReason("u1", {...notif, createdAt: 200}, KEY, keyOf, {personUid: "u1"}), "superseded");
});

test("좌석이 삭제됐으면 안 보낸다", () => {
  assert.equal(seatNotifySkipReason("u1", notif, KEY, keyOf, null), "seat_gone");
});

test("좌석 경로를 모르는 옛 문서는 알림 문서만 보고 보낸다", () => {
  assert.equal(seatNotifySkipReason("u1", notif, KEY, keyOf, undefined), "");
});
