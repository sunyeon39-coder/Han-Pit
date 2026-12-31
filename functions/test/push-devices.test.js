/** 기기 여러 대 알림 — 같은 계정으로 알림을 켠 기기 모두에 보낸다 (예전엔 마지막 기기 하나만, 2026-12-31) */
const test = require("node:test");
const assert = require("node:assert/strict");
const {FakeDb, FieldValue} = require("./fake-firestore");
const {userPushTokens, pushTokenKey, sendToUserDevices, MAX_PUSH_DEVICES} = require("../push-common");

const K = pushTokenKey;
const dev = (token, at) => ({[K(token)]: {token, at}});

test("마지막 기기 먼저, 그다음 최근 순 · 중복·죽은 토큰 제외", () => {
  const data = {
    fcmToken: "tokB",
    fcmTokens: {...dev("tokA", 100), ...dev("tokB", 300), ...dev("tokC", 200), ...dev("tokDead", 400)},
    fcmTokensDead: {[K("tokDead")]: 1}
  };
  assert.deepEqual(userPushTokens(data), ["tokB", "tokC", "tokA"]);
  assert.deepEqual(userPushTokens({fcmToken: "x", fcmTokenDead: "x"}), []);
  assert.deepEqual(userPushTokens({fcmToken: "only"}), ["only"]); // 예전 문서
  assert.deepEqual(userPushTokens({}), []);
});

test("최대 기기 수", () => {
  const map = {};
  for (let i = 0; i < 9; i++) Object.assign(map, dev(`tok${i}`, i));
  const out = userPushTokens({fcmTokens: map});
  assert.equal(out.length, MAX_PUSH_DEVICES);
  assert.equal(out[0], "tok8");
});

test("토큰 키는 Firestore 필드 이름으로 안전", () => {
  assert.match(K("abc:APA91b-xy_z/+="), /^t_[A-Za-z0-9_]+$/);
  assert.notEqual(K("a".repeat(50) + "1"), K("a".repeat(50) + "2"));
});

function fakeMessaging(deadTokens = [], flaky = []) {
  const sent = [];
  return {
    sent,
    send: async (msg) => {
      if (deadTokens.includes(msg.token)) throw Object.assign(new Error("nr"), {code: "messaging/registration-token-not-registered"});
      if (flaky.includes(msg.token)) throw Object.assign(new Error("unavailable"), {code: "messaging/internal-error"});
      sent.push(msg.token);
      return "ok";
    }
  };
}

test("모든 기기에 보내고, 죽은 기기만 목록에서 지운다", async () => {
  const db = new FakeDb();
  const data = {fcmToken: "tokB", fcmTokens: {...dev("tokA", 100), ...dev("tokB", 300)}};
  db.seed("users/u1", data);
  const m = fakeMessaging(["tokA"]);
  const r = await sendToUserDevices(m, db.doc("users/u1"), data, {data: {body: "hi"}}, FieldValue);
  assert.deepEqual(m.sent, ["tokB"]);
  assert.deepEqual({tokens: r.tokens, sent: r.sent, dead: r.dead, error: r.error}, {tokens: 2, sent: 1, dead: 1, error: null});
  const u = db.get("users/u1");
  assert.equal(u.fcmToken, "tokB", "살아 있는 마지막 기기는 그대로");
  assert.deepEqual(Object.keys(u.fcmTokens), [K("tokB")]);
  assert.ok(u.fcmTokensDead[K("tokA")]);
  assert.deepEqual(userPushTokens(u), ["tokB"]);
});

test("마지막 기기 토큰이 죽으면 fcmToken 도 비운다", async () => {
  const db = new FakeDb();
  const data = {fcmToken: "tokB", fcmTokens: dev("tokB", 300)};
  db.seed("users/u1", data);
  const r = await sendToUserDevices(fakeMessaging(["tokB"]), db.doc("users/u1"), data, {data: {}}, FieldValue);
  assert.equal(r.sent, 0);
  assert.equal(r.error, null, "죽은 토큰뿐이면 재시도할 오류 아님");
  assert.equal(db.get("users/u1").fcmToken, "");
  assert.equal(db.get("users/u1").fcmTokenDead, "tokB");
});

test("한 대도 못 보냈고 일시 오류면 error 로 알려 재시도하게", async () => {
  const db = new FakeDb();
  const data = {fcmToken: "tokB"};
  const r = await sendToUserDevices(fakeMessaging([], ["tokB"]), db.doc("users/u1"), data, {data: {}}, FieldValue);
  assert.equal(r.sent, 0);
  assert.equal(r.error.code, "messaging/internal-error");
});

test("토큰 없으면 아무것도 안 한다", async () => {
  const db = new FakeDb();
  const r = await sendToUserDevices(fakeMessaging(), db.doc("users/u1"), {}, {data: {}}, FieldValue);
  assert.deepEqual(r, {tokens: 0, sent: 0, dead: 0, error: null});
});
