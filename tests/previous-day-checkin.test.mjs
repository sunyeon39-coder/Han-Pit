// 어제 퇴근을 안 누른 딜러 — 오늘 대기자로 되살리거나 "이미 출근"으로 바꾸지 않는다
import test from "node:test";
import assert from "node:assert/strict";

const { buildMissingGlobalWaitingRestoreList } = await import("../js/shared/tournament-waiting-queue.js");
const { isWaitingRowProofOfToday } = await import("../js/shared/attendance-operational-day.js");
const now = Date.now();
const old = now - 30 * 3600 * 1000;
const restore = (row) =>
  buildMissingGlobalWaitingRestoreList({ tournamentId: "T1", attendanceWaitingRows: [{ uid: "ua", nickname: "A", status: "waiting", ...row }] }).length;

test("어제 출석만 남은 사람은 대기 줄을 되살리지 않는다", () => {
  assert.equal(restore({ checkedInAt: old, statusChangedAt: old }), 0);
  assert.equal(restore({ checkedInAt: old }), 0);
});

test("오늘 출근한 사람·밤새 일하다 오늘 대기로 나온 사람은 그대로 되살린다", () => {
  assert.equal(restore({ checkedInAt: now, statusChangedAt: now }), 1);
  assert.equal(restore({ checkedInAt: old, statusChangedAt: now }), 1);
});

test("오늘 출근한 근거가 되는 대기 줄만 인정", () => {
  const left = { status: "waiting", checkedInAt: old, statusChangedAt: old };
  assert.equal(isWaitingRowProofOfToday({ source: "checkin" }, old, left), false);
  assert.equal(isWaitingRowProofOfToday({ source: "attendance_restore" }, now, left), false);
  assert.equal(isWaitingRowProofOfToday({ source: "manual" }, now, left), true, "관리자가 오늘 넣은 줄");
  assert.equal(isWaitingRowProofOfToday({ source: "attendance_restore" }, now, { ...left, statusChangedAt: now }), true, "밤샘 근무");
});
