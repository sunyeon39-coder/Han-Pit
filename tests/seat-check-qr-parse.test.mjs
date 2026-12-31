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
