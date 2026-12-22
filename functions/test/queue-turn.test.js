/**
 * 대기 순번 임박 알림(functions/queue-turn.js) — 순서 계산 + 실제 트리거를 메모리 Firestore 로.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const {FakeDb, installFakeAdmin, messaging} = require("./fake-firestore");

const db = new FakeDb();
installFakeAdmin(db);
const fns = require("../index.js");
const {computeQueueOrder, pickRowsToNotify, orderMayHaveChanged, MIN_WAIT_MS} = require("../queue-turn");

const TID = "T1";
const NOW = 1_800_000_000_000;
const MIN = 60 * 1000;
const names = (order) => order.map((r) => r.name);

test("순서: 오래 기다린 순, 근무 전·BLOCK·착석·교대 예약·퇴근·다른 대회 제외", () => {
  const rows = [
    {id: "a", uid: "ua", name: "A", joinedAt: NOW - 30 * MIN},
    {id: "b", uid: "ub", name: "B", joinedAt: NOW - 40 * MIN},
    {id: "c", uid: "uc", name: "C", joinedAt: NOW - 50 * MIN, preShift: true},
    {id: "d", uid: "ud", name: "D", joinedAt: NOW - 60 * MIN, blockChecked: true},
    {id: "e", uid: "ue", name: "E", joinedAt: NOW - 70 * MIN},
    {id: "f", uid: "uf", name: "F", joinedAt: NOW - 80 * MIN},
    {id: "g", uid: "ug", name: "G", joinedAt: NOW - 90 * MIN},
    {id: "h", uid: "uh", name: "H", joinedAt: NOW - 95 * MIN, tournamentId: "OTHER"},
    {id: "m", uid: "", name: "M", joinedAt: NOW - 35 * MIN}
  ];
  const seats = [
    {person: "E", personUid: "ue"},
    {person: "Z", personUid: "uz", incomingPerson: "F", incomingPersonUid: "uf"}
  ];
  const order = computeQueueOrder(rows, seats, TID, NOW, new Set(["ug"]));
  assert.deepEqual(names(order), ["B", "M", "A"]);
});

test("순서: BLOCK 누적 시간만큼 뒤로 (미래가 되면 진입 시각 그대로)", () => {
  const rows = [
    {id: "a", uid: "ua", name: "A", joinedAt: NOW - 30 * MIN, blockAccumulatedMs: 20 * MIN},
    {id: "b", uid: "ub", name: "B", joinedAt: NOW - 20 * MIN},
    {id: "c", uid: "uc", name: "C", joinedAt: NOW - 5 * MIN, blockAccumulatedMs: 60 * MIN}
  ];
  // A: 30분 전 + 20분 = 10분 전 / B: 20분 전 / C: 미래라 5분 전 그대로 → B, A, C
  assert.deepEqual(names(computeQueueOrder(rows, [], TID, NOW)), ["B", "A", "C"]);
});

test("알림 대상: 2번째까지, 3분 이상 기다린 계정 있는 사람, 이미 보낸 대기 회차는 제외", () => {
  const order = [
    {id: "a", uid: "ua", joinedAt: NOW - 10 * MIN},
    {id: "b", uid: "ub", joinedAt: NOW - MIN_WAIT_MS + 1000},
    {id: "c", uid: "uc", joinedAt: NOW - 20 * MIN}
  ];
  assert.deepEqual(pickRowsToNotify(order, NOW).map((x) => [x.row.id, x.position]), [["a", 1]]);
  order[0].queueTurnNotifyKey = `queue|ua|${NOW - 10 * MIN}`;
  assert.deepEqual(pickRowsToNotify(order, NOW), []);
  // 다시 대기에 들어오면(진입 시각이 바뀌면) 새로 보낸다
  order[0].joinedAt = NOW - 5 * MIN;
  assert.equal(pickRowsToNotify(order, NOW).length, 1);
});

test("알림 키만 바뀐 자기 쓰기는 다시 계산하지 않는다", () => {
  const row = {uid: "ua", joinedAt: 1};
  assert.equal(orderMayHaveChanged(row, {...row, queueTurnNotifyKey: "k"}), false);
  assert.equal(orderMayHaveChanged(row, {...row, blockChecked: true}), true);
  assert.equal(orderMayHaveChanged(null, row), true);
});

function event(entryId, before, after) {
  const mk = (data) => (data ? {exists: true, data: () => structuredClone(data)} : {exists: false, data: () => undefined});
  return {params: {tid: TID, entryId}, data: {before: mk(before), after: mk(after)}};
}

test("트리거: 2번째 안에 든 사람에게 한 번만 푸시, 키 기록", async () => {
  db.docs.clear();
  messaging.sent.length = 0;
  const now = Date.now();
  db.seed(`tournaments/${TID}/global_waiting/w_ua`, {uid: "ua", name: "A", tournamentId: TID, joinedAt: now - 30 * MIN});
  db.seed(`tournaments/${TID}/global_waiting/w_ub`, {uid: "ub", name: "B", tournamentId: TID, joinedAt: now - 20 * MIN});
  db.seed(`tournaments/${TID}/global_waiting/w_uc`, {uid: "uc", name: "C", tournamentId: TID, joinedAt: now - 10 * MIN});
  db.seed("users/ua", {fcmToken: "tokA"});
  db.seed("users/ub", {fcmToken: "tokB", lang: "en"});
  db.seed("users/uc", {fcmToken: "tokC"});
  db.seed(`dealer_attendance/${TID}__ua`, {status: "checked_out"}); // A 는 퇴근 → B, C 가 1·2번째

  const created = db.get(`tournaments/${TID}/global_waiting/w_uc`);
  await fns.notifyWaitingQueueTurn.run(event("w_uc", null, created));

  const tokens = messaging.sent.map((m) => m.token).sort();
  assert.deepEqual(tokens, ["tokB", "tokC"]);
  assert.match(messaging.sent.find((m) => m.token === "tokB").data.body, /Queue #1/);
  assert.match(messaging.sent.find((m) => m.token === "tokC").data.body, /대기 2번째/);
  assert.ok(db.get(`tournaments/${TID}/global_waiting/w_ub`).queueTurnNotifyKey);

  // 같은 상태로 다시 돌아도 중복 발송 없음
  await fns.notifyWaitingQueueTurn.run(event("w_uc", null, created));
  assert.equal(messaging.sent.length, 2);
});

test("트리거: 근무 전·BLOCK 인 사람은 순번에 안 들어가고 알림도 없음", async () => {
  db.docs.clear();
  messaging.sent.length = 0;
  const now = Date.now();
  db.seed(`tournaments/${TID}/global_waiting/w_ua`, {uid: "ua", name: "A", joinedAt: now - 30 * MIN, preShift: true});
  db.seed(`tournaments/${TID}/global_waiting/w_ub`, {uid: "ub", name: "B", joinedAt: now - 20 * MIN, blockChecked: true});
  db.seed("users/ua", {fcmToken: "tokA"});
  db.seed("users/ub", {fcmToken: "tokB"});
  await fns.notifyWaitingQueueTurn.run(event("w_ua", null, db.get(`tournaments/${TID}/global_waiting/w_ua`)));
  assert.equal(messaging.sent.length, 0);
});

test("트리거: 대회 삭제 중(purging)·이미 지워진 대회에서 대기 줄이 지워질 땐 알림 없음", async () => {
  const now = Date.now();
  for (const tournamentDoc of [{name: "X", purging: true}, null]) {
    db.docs.clear();
    messaging.sent.length = 0;
    if (tournamentDoc) db.seed(`tournaments/${TID}`, tournamentDoc);
    db.seed(`tournaments/${TID}/global_waiting/w_ub`, {uid: "ub", name: "B", tournamentId: TID, joinedAt: now - 20 * MIN});
    db.seed("users/ub", {fcmToken: "tokB"});
    // 앞사람 A 의 줄이 지워짐 → 평소라면 B 가 1번째로 당겨져 알림
    await fns.notifyWaitingQueueTurn.run(event("w_ua", {uid: "ua", name: "A", tournamentId: TID, joinedAt: now - 30 * MIN}, null));
    assert.equal(messaging.sent.length, 0);
  }
  // 대회가 정상이면 같은 상황에서 알림이 간다(위 검사가 의미 있는지 확인)
  db.docs.clear();
  messaging.sent.length = 0;
  db.seed(`tournaments/${TID}`, {name: "X"});
  db.seed(`tournaments/${TID}/global_waiting/w_ub`, {uid: "ub", name: "B", tournamentId: TID, joinedAt: now - 20 * MIN});
  db.seed("users/ub", {fcmToken: "tokB"});
  await fns.notifyWaitingQueueTurn.run(event("w_ua", {uid: "ua", name: "A", tournamentId: TID, joinedAt: now - 30 * MIN}, null));
  assert.equal(messaging.sent.length, 1);
});
