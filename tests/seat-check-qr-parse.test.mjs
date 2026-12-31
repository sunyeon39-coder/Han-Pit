// 앱 안 QR 스캐너 — 찍은 글자가 한핏 테이블 QR 인지 (js/shared/seat-check-call.js parseSeatCheckQr)
import test from "node:test";
import assert from "node:assert/strict";

const { parseSeatCheckQr } = await import("../js/shared/seat-check-call.js");
const O = "https://hanagency-c2c0e.web.app";

test("한핏 테이블 QR 은 대회·seatId 를 꺼낸다", () => {
  assert.deepEqual(parseSeatCheckQr(`${O}/seat-check.html?t=T1&s=seat_t01`, O), { t: "T1", s: "seat_t01" });
});

test("다른 사이트·다른 페이지·빠진 값·글자는 받지 않는다", () => {
  assert.equal(parseSeatCheckQr(`https://evil.example/seat-check.html?t=T1&s=x`, O), null);
  assert.equal(parseSeatCheckQr(`${O}/index.html?t=T1&s=x`, O), null);
  assert.equal(parseSeatCheckQr(`${O}/seat-check.html?t=T1`, O), null);
  assert.equal(parseSeatCheckQr(`그냥 글자`, O), null);
  assert.equal(parseSeatCheckQr(``, O), null);
});

test("web.app 에서 인쇄한 QR 을 github.io 로 연 앱에서 찍어도 받는다 (반대도)", () => {
  const G = "https://sunyeon39-coder.github.io";
  assert.deepEqual(parseSeatCheckQr(`${O}/seat-check.html?t=T1&s=seat_t01`, G), { t: "T1", s: "seat_t01" });
  assert.deepEqual(parseSeatCheckQr(`${G}/Han-Pit/seat-check.html?t=T1&s=seat_t02`, O), { t: "T1", s: "seat_t02" });
  assert.deepEqual(parseSeatCheckQr(`https://hanagency-c2c0e.firebaseapp.com/seat-check.html?t=T1&s=a`, G), { t: "T1", s: "a" });
  assert.equal(parseSeatCheckQr(`https://evil.example/seat-check.html?t=T1&s=x`, G), null);
  assert.equal(parseSeatCheckQr(`http://sunyeon39-coder.github.io/Han-Pit/seat-check.html?t=T1&s=x`, O), null);
});
