/**
 * 퇴근하면 Seat 비우기(functions/checkout-seat-clear.js) — 패치 계산 + 실제 트리거를 메모리 Firestore 로.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const {FakeDb, installFakeAdmin} = require("./fake-firestore");

const db = new FakeDb();
installFakeAdmin(db);
const fns = require("../index.js");
const {buildCheckoutSeatPatch, becameCheckedOut} = require("../checkout-seat-clear");

const TID = "T1";
const NOW = 1_800_000_000_000;

function event(docId, before, after) {
  const mk = (data) => (data ? {exists: true, data: () => structuredClone(data)} : {exists: false, data: () => undefined});
  return {params: {docId}, data: {before: mk(before), after: mk(after)}};
}

test("퇴근으로 바뀔 때만", () => {
  assert.equal(becameCheckedOut({status: "assigned"}, {status: "checked_out"}), true);
  assert.equal(becameCheckedOut(null, {status: "checked_out"}), true);
  assert.equal(becameCheckedOut({status: "checked_out"}, {status: "checked_out"}), false);
  assert.equal(becameCheckedOut({status: "checked_out"}, {status: "waiting"}), false);
  assert.equal(becameCheckedOut({status: "assigned"}, null), false);
});

test("패치: 앉은 좌석은 비우고 이력 남김, 교대 예약은 취소, 상관없는 좌석은 그대로", () => {
  const sat = buildCheckoutSeatPatch({person: "A", personUid: "ua", personEmail: "a@x", seatedAt: NOW - 1000, seatHistory: []}, "ua", NOW, NOW - 10);
  assert.equal(sat.person, "비어있음");
  assert.equal(sat.status, "empty");
  assert.deepEqual(sat.seatHistory.at(-1), {person: "A", personUid: "ua", personEmail: "a@x", seatedAt: NOW - 1000, leftAt: NOW - 10, reason: "checkout"});
  const inc = buildCheckoutSeatPatch({person: "B", personUid: "ub", incomingPerson: "A", incomingPersonUid: "ua"}, "ua", NOW);
  assert.equal(inc.person, undefined, "기존 점유자는 그대로");
  assert.equal(inc.incomingPerson, "");
  // 앉아 있는 좌석에 다른 사람 교대 예약이 걸려 있으면 예약은 그대로 둔다
  const keepIncoming = buildCheckoutSeatPatch({person: "A", personUid: "ua", incomingPerson: "C", incomingPersonUid: "uc"}, "ua", NOW);
  assert.equal(keepIncoming.person, "비어있음");
  assert.equal(keepIncoming.incomingPerson, undefined);
  assert.equal(buildCheckoutSeatPatch({person: "B", personUid: "ub"}, "ua", NOW), null);
});

test("트리거: 본인 퇴근 → 앉은 Seat 비움 · 예약 취소 · 다른 사람 좌석 그대로", async () => {
  db.docs.clear();
  db.seed(`tournaments/${TID}/global_seats/s1`, {seatId: "s1", person: "A", personUid: "ua", status: "occupied", seatedAt: NOW - 5000});
  db.seed(`tournaments/${TID}/global_seats/s2`, {seatId: "s2", person: "B", personUid: "ub", status: "occupied", incomingPerson: "A", incomingPersonUid: "ua"});
  db.seed(`tournaments/${TID}/global_seats/s3`, {seatId: "s3", person: "C", personUid: "uc", status: "occupied"});
  const after = {uid: "ua", tournamentId: TID, status: "checked_out", checkedOutAt: NOW};
  db.seed(`dealer_attendance/${TID}__ua`, after);
  await fns.clearCheckedOutSeats.run(event(`${TID}__ua`, {uid: "ua", tournamentId: TID, status: "assigned"}, after));
  const s1 = db.get(`tournaments/${TID}/global_seats/s1`);
  assert.equal(s1.person, "비어있음");
  assert.equal(s1.seatHistory.at(-1).reason, "checkout");
  const s2 = db.get(`tournaments/${TID}/global_seats/s2`);
  assert.equal(s2.person, "B");
  assert.equal(s2.incomingPerson, "");
  assert.equal(db.get(`tournaments/${TID}/global_seats/s3`).person, "C");
});

test("트리거: 처리 전에 다시 출근했으면 건드리지 않음", async () => {
  db.docs.clear();
  db.seed(`tournaments/${TID}/global_seats/s1`, {seatId: "s1", person: "A", personUid: "ua", status: "occupied"});
  db.seed(`dealer_attendance/${TID}__ua`, {uid: "ua", tournamentId: TID, status: "waiting"});
  await fns.clearCheckedOutSeats.run(event(`${TID}__ua`, {status: "assigned"}, {uid: "ua", tournamentId: TID, status: "checked_out"}));
  assert.equal(db.get(`tournaments/${TID}/global_seats/s1`).person, "A");
});
