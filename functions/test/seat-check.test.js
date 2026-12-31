/**
 * QR 착석 확인 (functions/seat-check.js) — 찍은 사람이 그 Seat 에 배정된 사람일 때만 기록되는지.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const {FakeDb, installFakeAdmin} = require("./fake-firestore");

const db = new FakeDb();
installFakeAdmin(db);
const {seatCheckIn} = require("../seat-check.js");

const TID = "T1";
const NOW = 1_800_000_000_000;
const seatPath = (id) => `tournaments/${TID}/global_seats/ev__box__${id}`;
const checkPath = (id) => `tournaments/${TID}/seat_checks/${id}`;

test("앉아 있는 사람이 찍으면 그 배치(seatedAt)에 대한 확인으로 기록", async () => {
  db.docs.clear();
  db.seed(seatPath("s1"), {seatId: "s1", label: "1", person: "A", personUid: "ua", seatedAt: NOW - 60000});
  const r = await seatCheckIn(db, {uid: "ua", tournamentId: TID, seatId: "s1", now: NOW});
  assert.equal(r.ok, true);
  assert.equal(r.label, "1");
  const c = db.get(checkPath("s1"));
  assert.equal(c.uid, "ua");
  assert.equal(c.kind, "person");
  assert.equal(c.forAt, NOW - 60000);
  assert.equal(c.at, NOW);
});

test("교대로 들어올 사람이 찍으면 그 교대(incomingAt)에 대한 확인", async () => {
  db.docs.clear();
  db.seed(seatPath("s2"), {
    seatId: "s2", label: "2", person: "A", personUid: "ua", seatedAt: NOW - 3600000,
    incomingPerson: "B", incomingPersonUid: "ub", incomingAt: NOW - 6 * 60000
  });
  const r = await seatCheckIn(db, {uid: "ub", tournamentId: TID, seatId: "s2", now: NOW});
  assert.equal(r.ok, true);
  assert.equal(r.kind, "incoming");
  const c = db.get(checkPath("s2"));
  assert.equal(c.uid, "ub");
  assert.equal(c.forAt, NOW - 6 * 60000);
});

test("배정되지 않은 사람은 기록하지 않음", async () => {
  db.docs.clear();
  db.seed(seatPath("s3"), {seatId: "s3", label: "3", person: "A", personUid: "ua", seatedAt: NOW});
  const r = await seatCheckIn(db, {uid: "uz", tournamentId: TID, seatId: "s3", now: NOW});
  assert.equal(r.ok, false);
  assert.equal(r.reason, "not_assigned");
  assert.equal(db.get(checkPath("s3")), undefined);
});

test("Seat 를 다른 카드로 옮겨 문서 ID 가 바뀌어도 seatId 로 찾음", async () => {
  db.docs.clear();
  db.seed(`tournaments/${TID}/global_seats/ev2__box9__s5`, {seatId: "s5", label: "5", person: "A", personUid: "ua", seatedAt: NOW});
  const r = await seatCheckIn(db, {uid: "ua", tournamentId: TID, seatId: "s5", now: NOW});
  assert.equal(r.ok, true);
  assert.equal(db.get(checkPath("s5")).seatDocId, "ev2__box9__s5");
});

test("빈 Seat · 없는 Seat · 잘못된 경로", async () => {
  db.docs.clear();
  db.seed(seatPath("s4"), {seatId: "s4", label: "4", person: "비어있음", personUid: "", seatedAt: null});
  assert.equal((await seatCheckIn(db, {uid: "ua", tournamentId: TID, seatId: "s4", now: NOW})).reason, "not_assigned");
  assert.equal((await seatCheckIn(db, {uid: "ua", tournamentId: TID, seatId: "nope", now: NOW})).reason, "seat_not_found");
  assert.equal((await seatCheckIn(db, {uid: "ua", tournamentId: TID, seatId: "a/b", now: NOW})).reason, "bad_request");
  assert.equal((await seatCheckIn(db, {uid: "", tournamentId: TID, seatId: "s4", now: NOW})).reason, "unauthenticated");
});

test("같은 seatId 문서가 둘이면(카드 이동 잔재) 찍은 본인이 배정된 문서로 확인", async () => {
  db.docs.clear();
  db.seed(`tournaments/${TID}/global_seats/old__box__s9`, {seatId: "s9", label: "9", person: "X", personUid: "ux", seatedAt: NOW - 3600000});
  db.seed(`tournaments/${TID}/global_seats/new__box__s9`, {seatId: "s9", label: "9", person: "비어있음", incomingPerson: "B", incomingPersonUid: "ub", incomingAt: NOW - 60000});
  const r = await seatCheckIn(db, {uid: "ub", tournamentId: TID, seatId: "s9", now: NOW});
  assert.equal(r.ok, true);
  assert.equal(r.kind, "incoming");
  assert.equal(db.get(checkPath("s9")).seatDocId, "new__box__s9");
});
