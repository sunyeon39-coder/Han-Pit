/** 인건비 엑셀 "근무 시간표" 시트 — js/index/payroll-timeline-sheet.js */
import test from "node:test";
import assert from "node:assert/strict";
import { buildTimelineSheetForDay, operationalDayKeyKst, timelineSheetName, TIMELINE_BAR } from "../js/index/payroll-timeline-sheet.js";

// 2026-12-24 (서울) 시각 → ms
const kst = (h, m = 0, day = 24) => Date.UTC(2026, 11, day, h - 9, m);

test("운영일은 서울 06:00 기준", () => {
  assert.equal(operationalDayKeyKst(kst(5, 59)), "2026-12-23");
  assert.equal(operationalDayKeyKst(kst(6, 0)), "2026-12-24");
  assert.equal(operationalDayKeyKst(kst(2, 0, 25)), "2026-12-24", "밤샘(다음날 02시)은 전날 운영일");
});

test("출근~퇴근이 15분 칸 막대로, 정보 칸(출근·퇴근·근무)과 함께", () => {
  const rows = [
    { name: "B", sessions: [{ startMs: kst(10, 0), endMs: kst(11, 0) }] },
    { name: "A", sessions: [{ startMs: kst(9, 10), endMs: kst(10, 0) }, { startMs: kst(10, 30), endMs: kst(12, 0) }] },
    { name: "다른날", sessions: [{ startMs: kst(10, 0, 23), endMs: kst(12, 0, 23) }] }
  ];
  const sheet = buildTimelineSheetForDay(rows, "2026-12-24");
  const [header, a, b] = sheet.aoa;
  assert.equal(sheet.aoa.length, 3, "그 날 근무한 사람만");
  assert.deepEqual(header.slice(0, 5), ["이름", "출근", "퇴근", "근무", "09:00"]);
  assert.equal(header.length, 4 + 3 * 4, "09:00~12:00 → 12칸");
  assert.deepEqual(a.slice(0, 4), ["A", "09:10", "12:00", "2:20"], "첫 출근·마지막 퇴근·합계 (먼저 출근한 사람이 위)");
  // A: 09:10~10:00 → 09:00 칸은 5분만(빈칸), 09:15·09:30·09:45 채움 / 10:00·10:15 빔 / 10:30~ 채움
  assert.deepEqual(a.slice(4).join("|"), ["", "█", "█", "█", "", "", "█", "█", "█", "█", "█", "█"].join("|"));
  assert.equal(b.slice(4).filter((x) => x === TIMELINE_BAR).length, 4);
  assert.equal(sheet.merges.length, 3, "정시마다 4칸 합친 머리글");
});

test("지금 근무 중이면 퇴근 칸에 '근무 중', 막대는 지금까지", () => {
  const now = kst(14, 0);
  const sheet = buildTimelineSheetForDay([{ name: "C", sessions: [{ startMs: kst(12, 0), open: true }] }], "2026-12-24", now);
  assert.equal(sheet.aoa[1][2], "근무 중");
  assert.equal(sheet.aoa[1].slice(4).filter((x) => x === TIMELINE_BAR).length, 8);
});

test("근무한 사람이 없으면 시트를 만들지 않는다", () => {
  assert.equal(buildTimelineSheetForDay([{ name: "X", sessions: [] }], "2026-12-24"), null);
});

test("시트 이름", () => {
  assert.equal(timelineSheetName("2026-12-24"), "시간표 12-24");
});
