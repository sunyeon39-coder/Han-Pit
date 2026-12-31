/**
 * 배치 알림 전송(notifyLayoutSeatAssigned) — 밀어내기 교대로 옮겨 갈 딜러에게 공개 시점(5분)에 실제로 보내는지.
 * 예전엔 옮겨 갈 자리에 아직 앞사람이 앉아 있어 not_on_seat 로 건너뛰고, 10분 확정 뒤에야 나갔다 (2026-12-31).
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const {FakeDb, installFakeAdmin, messaging} = require("./fake-firestore");

const db = new FakeDb();
installFakeAdmin(db);
const fns = require("../index.js");

const TID = "T1";
const NOW = Date.now();
const HEAD = `tournaments/${TID}/global_seats/ev__B1__seat_h`;
const TARGET = `tournaments/${TID}/global_seats/ev__B1__seat_a`;
const INCOMING_AT = NOW - 5 * 60 * 1000 - 2000;

function event(uid, after) {
  return {
    params: {uid},
    data: {
      before: {exists: false, data: () => undefined},
      after: {exists: true, data: () => structuredClone(after), ref: db.doc(`layout_notifications/${uid}`)}
    }
  };
}

function seed({headChain = true} = {}) {
  db.docs.clear();
  messaging.sent.length = 0;
  db.seed(HEAD, {
    seatId: "seat_h", label: "1", person: "A", personUid: "u0", seatedAt: NOW - 3600000,
    incomingPerson: "N", incomingPersonUid: "uN", incomingAt: INCOMING_AT,
    ...(headChain ? {rotationChain: {forIncomingAt: INCOMING_AT, movers: [{uid: "u0", toSeatId: "seat_a"}, {uid: "u1", toSeatId: "seat_b"}]}} : {})
  });
  // 옮겨 갈 자리 — 확정 전까지 앞사람(u1)이 앉아 있다
  db.seed(TARGET, {seatId: "seat_a", label: "2", person: "B", personUid: "u1", seatedAt: NOW - 1800000});
  db.seed("users/u0", {fcmToken: "tok-u0", lang: "ko"});
  const n = {
    type: "seat_assigned", acknowledged: false, seatChanged: true,
    tournamentId: TID, eventId: "ev", boxId: "B1", seatId: "seat_a", seatLabel: "2",
    createdAt: NOW - 5 * 60 * 1000, notifyAt: NOW - 1000,
    chainHeadPath: HEAD, chainForIncomingAt: INCOMING_AT,
    fcmSeatNotifyDedupKey: "", fcmSeatNotifySending: ""
  };
  db.seed("layout_notifications/u0", n);
  return n;
}

test("체인으로 옮겨 갈 딜러에게 공개 시점에 [배치 변경] 알림을 보낸다", async () => {
  const n = seed();
  await fns.notifyLayoutSeatAssigned.run(event("u0", n));
  assert.equal(messaging.sent.length, 1, "알림 1건 전송");
  assert.equal(messaging.sent[0].token, "tok-u0");
  assert.match(messaging.sent[0].data.body, /2/);
  assert.ok(db.get("layout_notifications/u0").fcmSeatNotifyDedupKey, "보낸 표시");
});

test("교대가 취소돼 체인 계획이 없으면 보내지 않는다", async () => {
  const n = seed({headChain: false});
  await fns.notifyLayoutSeatAssigned.run(event("u0", n));
  assert.equal(messaging.sent.length, 0);
});

test("체인 표시 없는 알림은 예전처럼 자리에 없으면 보내지 않는다", async () => {
  const n = seed();
  const plain = {...n, chainHeadPath: "", chainForIncomingAt: 0};
  db.seed("layout_notifications/u0", plain);
  await fns.notifyLayoutSeatAssigned.run(event("u0", plain));
  assert.equal(messaging.sent.length, 0);
});

test("같은 계정의 기기 두 대 모두에 배치 알림을 보낸다", async () => {
  const n = seed();
  const {pushTokenKey} = require("../push-common");
  db.seed("users/u0", {fcmToken: "tok-phone", fcmTokens: {[pushTokenKey("tok-phone")]: {token: "tok-phone", at: 2}, [pushTokenKey("tok-tablet")]: {token: "tok-tablet", at: 1}}});
  await fns.notifyLayoutSeatAssigned.run(event("u0", n));
  assert.deepEqual(messaging.sent.map((m) => m.token).sort(), ["tok-phone", "tok-tablet"]);
  assert.ok(db.get("layout_notifications/u0").fcmSeatNotifyDedupKey, "보낸 표시는 한 번");
});
