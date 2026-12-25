/**
 * 출퇴근 시각 서버 검증(functions/attendance-guard.js) 순수 함수 테스트.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const {FakeDb, installFakeAdmin} = require("./fake-firestore");

installFakeAdmin(new FakeDb());
const {validateAttendanceWrite, validateWaitingWrite, validateLogCreate, TOLERANCE_MS} = require("../attendance-guard");

const T = 1_800_000_000_000;
const H = 60 * 60 * 1000;

test("출근: 방금 시각이면 통과", () => {
  assert.deepEqual(validateAttendanceWrite({status: "checked_out"}, {status: "waiting", checkedInAt: T - 60000}, T), {});
});

test("출근: 6시간 전으로 쓴 새 출근은 지금으로 되돌림", () => {
  assert.deepEqual(validateAttendanceWrite({status: "checked_out"}, {status: "waiting", checkedInAt: T - 6 * H}, T), {checkedInAt: T});
});

test("근무 중 출근 시각만 당기면 원래 값으로", () => {
  const before = {status: "assigned", checkedInAt: T - 2 * H};
  assert.deepEqual(validateAttendanceWrite(before, {status: "assigned", checkedInAt: T - 5 * H}, T), {checkedInAt: T - 2 * H});
});

test("출근 시각이 검증된 기준값(대기 진입 시각)과 같으면 과거여도 통과", () => {
  const anchor = T - 3 * H;
  assert.deepEqual(validateAttendanceWrite({status: "checked_out"}, {status: "waiting", checkedInAt: anchor}, T, new Set([anchor])), {});
});

test("바뀌지 않은 과거 출근 시각은 통과", () => {
  const b = {status: "assigned", checkedInAt: T - 8 * H};
  assert.deepEqual(validateAttendanceWrite(b, {...b, status: "waiting"}, T), {});
});

test("어제 출근이 퇴근 없이 남은 채 오늘 출근하기 — 누적 휴식 0 으로 초기화 허용", () => {
  const before = {status: "waiting", checkedInAt: T - 30 * H, totalBreakMs: 40 * 60000};
  assert.deepEqual(validateAttendanceWrite(before, {status: "waiting", checkedInAt: T - 1000, totalBreakMs: 0}, T), {});
});

test("같은 운영일 안에서 출근 시각만 지금으로 바꿔 휴식 0 으로 만들기는 되돌림", () => {
  const before = {status: "waiting", checkedInAt: T - 2 * H, totalBreakMs: 40 * 60000};
  assert.deepEqual(validateAttendanceWrite(before, {status: "waiting", checkedInAt: T - 1000, totalBreakMs: 0}, T), {totalBreakMs: 40 * 60000});
});

test("휴식 중 휴식 시작 시각을 늦추면 되돌림", () => {
  const before = {status: "break", breakStartedAt: T - H};
  assert.deepEqual(validateAttendanceWrite(before, {status: "break", breakStartedAt: T - 60000}, T), {breakStartedAt: T - H});
});

test("누적 휴식을 줄이면 되돌리고, 휴식 끝낼 땐 서버가 더한 값", () => {
  assert.deepEqual(
    validateAttendanceWrite({status: "waiting", totalBreakMs: 30 * 60000}, {status: "waiting", totalBreakMs: 0}, T),
    {totalBreakMs: 30 * 60000}
  );
  const before = {status: "break", breakStartedAt: T - H, totalBreakMs: 0};
  const out = validateAttendanceWrite(before, {status: "waiting", totalBreakMs: 1000}, T);
  assert.equal(out.totalBreakMs, H);
  // 정상적으로 더해 쓴 값은 통과
  assert.deepEqual(validateAttendanceWrite(before, {status: "waiting", totalBreakMs: H}, T), {});
});

test("새 출근(비활성→활성)이면 누적 휴식 0 초기화 허용", () => {
  assert.deepEqual(validateAttendanceWrite({status: "checked_out", totalBreakMs: H}, {status: "waiting", checkedInAt: T, totalBreakMs: 0}, T), {});
});

test("대기 행: 진입 시각을 과거로 당기면 되돌림, 허용 폭 안은 통과", () => {
  assert.deepEqual(validateWaitingWrite({joinedAt: T - 60000}, {joinedAt: T - 3 * H}, T), {joinedAt: T - 60000});
  assert.deepEqual(validateWaitingWrite({}, {joinedAt: T - 3 * H}, T), {joinedAt: T});
  assert.deepEqual(validateWaitingWrite({}, {joinedAt: T - TOLERANCE_MS + 1000}, T), {});
});

test("대기 행: 근무자가 근무 전·BLOCK 을 직접 풀면 되돌림", () => {
  assert.deepEqual(validateWaitingWrite({preShift: true, preShiftAt: 5}, {preShift: false}, T), {preShift: true, preShiftAt: 5});
  assert.deepEqual(validateWaitingWrite({blockChecked: true, blockCheckedAt: 7}, {blockChecked: false}, T), {blockChecked: true, blockCheckedAt: 7});
  assert.deepEqual(validateWaitingWrite({preShift: false}, {preShift: true}, T), {}, "켜는 건 허용");
});

test("로그: 오래된 createdAt·조작된 newCheckedInAt 교정", () => {
  assert.deepEqual(validateLogCreate({createdAt: T - 2 * H}, T), {createdAt: T});
  const anchor = T - 4 * H;
  assert.deepEqual(validateLogCreate({createdAt: T, newCheckedInAt: anchor}, T, new Set([anchor])), {});
  assert.deepEqual(validateLogCreate({createdAt: T, newCheckedInAt: T - 9 * H}, T, new Set([anchor])), {newCheckedInAt: anchor});
});
