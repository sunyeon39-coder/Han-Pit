// QR 착석 확인 판정 (js/shared/seat-check-status.js)
import test from "node:test";
import assert from "node:assert/strict";

const { getSeatCheckStatus } = await import("../js/shared/seat-check-status.js");
const MIN = 60000;
const T0 = 1_800_000_000_000;
const ON = { enabledAt: T0 - 60 * MIN };

const seated = (extra = {}) => ({ person: "A", personUid: "ua", seatedAt: T0, ...extra });

test("일반 배치: 5분 전엔 표시 없음 → 5~10분 기다림 → 10분 지나면 ⚠", () => {
  assert.equal(getSeatCheckStatus(seated(), null, { ...ON, now: T0 + 2 * MIN }).state, "");
  assert.equal(getSeatCheckStatus(seated(), null, { ...ON, now: T0 + 6 * MIN }).state, "waiting");
  assert.equal(getSeatCheckStatus(seated(), null, { ...ON, now: T0 + 11 * MIN }).state, "missing");
});

test("찍으면 ok — 기한 지나도 그대로", () => {
  const check = { uid: "ua", forAt: T0, kind: "person", at: T0 + 7 * MIN };
  const r = getSeatCheckStatus(seated(), check, { ...ON, now: T0 + 30 * MIN });
  assert.equal(r.state, "ok");
  assert.equal(r.at, T0 + 7 * MIN);
});

test("다른 사람·예전 배치의 확인은 무효", () => {
  const other = { uid: "ub", forAt: T0, kind: "person", at: T0 };
  assert.equal(getSeatCheckStatus(seated(), other, { ...ON, now: T0 + 11 * MIN }).state, "missing");
  const old = { uid: "ua", forAt: T0 - 120 * MIN, kind: "person", at: T0 - 110 * MIN };
  assert.equal(getSeatCheckStatus(seated(), old, { ...ON, now: T0 + 11 * MIN }).state, "missing");
});

test("즉시확인: 바로 기다림, 5분 지나면 ⚠", () => {
  const s = seated({ instantConfirm: true });
  assert.equal(getSeatCheckStatus(s, null, { ...ON, now: T0 + 1 * MIN }).state, "waiting");
  assert.equal(getSeatCheckStatus(s, null, { ...ON, now: T0 + 6 * MIN }).state, "missing");
});

test("교대 예약: 들어올 사람 기준, 확정 후에도 확인 이어받기", () => {
  const swap = seated({ seatedAt: T0 - 90 * MIN, incomingPerson: "B", incomingPersonUid: "ub", incomingAt: T0 });
  assert.equal(getSeatCheckStatus(swap, null, { ...ON, now: T0 + 6 * MIN }).state, "waiting");
  const check = { uid: "ub", forAt: T0, kind: "incoming", at: T0 + 7 * MIN };
  assert.equal(getSeatCheckStatus(swap, check, { ...ON, now: T0 + 8 * MIN }).state, "ok");
  // 서버 확정: B 가 앉고 seatedAt = 확정 시각, instantConfirm
  const finalized = { person: "B", personUid: "ub", seatedAt: T0 + 10.5 * MIN, instantConfirm: true };
  assert.equal(getSeatCheckStatus(finalized, check, { ...ON, now: T0 + 20 * MIN }).state, "ok");
  // 앉아 있던 A 의 확인은 B 교대에 쓰이지 않음
  const aCheck = { uid: "ua", forAt: T0 - 90 * MIN, kind: "person", at: T0 - 85 * MIN };
  assert.equal(getSeatCheckStatus(swap, aCheck, { ...ON, now: T0 + 11 * MIN }).state, "missing");
});

test("기능 켜기 전 배치 · 꺼짐 · uid 없는 사람 · 빈 Seat 은 표시 안 함", () => {
  assert.equal(getSeatCheckStatus(seated(), null, { enabledAt: T0 + MIN, now: T0 + 20 * MIN }).state, "");
  assert.equal(getSeatCheckStatus(seated(), null, { enabledAt: 0, now: T0 + 20 * MIN }).state, "");
  assert.equal(getSeatCheckStatus(seated({ personUid: "" }), null, { ...ON, now: T0 + 20 * MIN }).state, "");
  assert.equal(getSeatCheckStatus({ person: "비어있음" }, null, { ...ON, now: T0 + 20 * MIN }).state, "");
});
