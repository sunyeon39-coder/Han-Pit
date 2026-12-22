/**
 * 변경 기록 트리거 — 대회 삭제 중(purging)·이미 지운 대회에서 Seat·대기가 지워질 땐 기록을 남기지 않는다.
 * (브라우저로 대회를 지울 때 지운 대회 아래에 ops_audit 가 다시 생기던 것)
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const {FakeDb, installFakeAdmin} = require("./fake-firestore");

const db = new FakeDb();
installFakeAdmin(db);
const fns = require("../index.js");

const TID = "T1";
const mk = (data) => (data ? {exists: true, data: () => structuredClone(data)} : {exists: false, data: () => undefined});
const seatEvent = (id, before, after) => ({
  id: `ev_${id}_${Math.random()}`,
  time: new Date().toISOString(),
  authType: "app_user",
  authId: "admin1",
  params: {tid: TID, seatDocId: "s1"},
  data: {before: mk(before), after: mk(after)}
});
const auditCount = () => [...db.docs.keys()].filter((k) => k.startsWith(`tournaments/${TID}/ops_audit/`)).length;
const SEAT = {seatId: "seat_t01", person: "A", personUid: "ua"};

test("Seat 삭제: 대회 삭제 중·대회 없음이면 기록 안 함, 평소엔 기록", async () => {
  db.docs.clear();
  db.seed("users/admin1", {nickname: "관리자"});
  db.seed(`tournaments/${TID}`, {name: "X", purging: true});
  await fns.auditGlobalSeats.run(seatEvent(1, SEAT, null));
  assert.equal(auditCount(), 0);

  db.docs.delete(`tournaments/${TID}`);
  await fns.auditGlobalSeats.run(seatEvent(2, SEAT, null));
  assert.equal(auditCount(), 0);

  db.seed(`tournaments/${TID}`, {name: "X"});
  await fns.auditGlobalSeats.run(seatEvent(3, SEAT, null));
  assert.equal(auditCount(), 1);
});
