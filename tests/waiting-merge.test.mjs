// 화면 쪽 대기 행 재구성(js/global-layout/fs-waiting-merge.js) — 좌석에서 나온 사람의 "근무 전" 처리
import test from "node:test";
import assert from "node:assert/strict";

const { rebuildWaitingAfterSeatToWait } = await import("../js/global-layout/fs-waiting-merge.js");
const TID = "T1";
const NOW = 1_800_000_000_000;

test("Seat 비우기: 숨어 있던 근무 전 출근 행이 있어도 대기로 (preShift 끔)", () => {
  const hidden = { id: "w_ua", uid: "ua", name: "A", tournamentId: TID, source: "checkin", preShift: true, preShiftAt: NOW - 3600000, joinedAt: NOW - 3600000 };
  const rows = rebuildWaitingAfterSeatToWait([hidden], TID, { uid: "ua", name: "A" }, NOW, { source: "seat_clear", resetJoinedAt: true });
  const row = rows.find((r) => r.uid === "ua");
  assert.equal(row.id, "w_ua", "같은 문서를 갱신 (merge 대상)");
  assert.equal(row.preShift, false, "merge 로 써도 근무 전이 남지 않게 명시적으로 false");
  assert.equal(row.preShiftAt, null);
  assert.equal(row.joinedAt, NOW);
});

test("출석 복구처럼 근무 전이 맞는 호출은 그대로 근무 전", () => {
  const rows = rebuildWaitingAfterSeatToWait([], TID, { uid: "ub", name: "B" }, NOW, { source: "attendance_restore", preShift: true, preShiftAt: NOW });
  assert.equal(rows[0].preShift, true);
  assert.equal(rows[0].preShiftAt, NOW);
});

test("BLOCK 은 유지", () => {
  const prev = { id: "w_uc", uid: "uc", name: "C", tournamentId: TID, blockChecked: true, blockCheckedAt: 5 };
  const rows = rebuildWaitingAfterSeatToWait([prev], TID, { uid: "uc", name: "C" }, NOW, { source: "seat_clear" });
  assert.equal(rows[0].blockChecked, true);
  assert.equal(rows[0].preShift, false);
});
