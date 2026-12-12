/**
 * 변경 기록(functions/ops-audit.js) — 분류 함수 + 실제 트리거를 메모리 Firestore 로.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const {FakeDb, installFakeAdmin} = require("./fake-firestore");

const db = new FakeDb();
installFakeAdmin(db);
const fns = require("../index.js");
const {classifySeatChange, classifyWaitingChange, classifyAttendanceChange, pruneOpsAudit} = require("../ops-audit");

const TID = "T1";
const texts = (arr) => arr.map((e) => e.text);
const seat = (extra = {}) => ({seatId: "s12", label: "12", person: "비어있음", ...extra});

test("Seat: 배치 / 비우기 / 교체", () => {
  assert.deepEqual(texts(classifySeatChange(seat(), seat({person: "A", personUid: "ua"}))), ["SEAT 12 배치: A"]);
  assert.deepEqual(texts(classifySeatChange(seat({person: "A", personUid: "ua"}), seat())), ["SEAT 12 비우기: A"]);
  assert.deepEqual(texts(classifySeatChange(seat({person: "A", personUid: "ua"}), seat({person: "B", personUid: "ub"}))), ["SEAT 12 교체: A → B"]);
});

test("Seat: 교대 예약 / 즉시 / 취소 / 변경 / 확정", () => {
  const a = seat({person: "A", personUid: "ua"});
  const r = {...a, incomingPerson: "B", incomingPersonUid: "ub"};
  assert.deepEqual(texts(classifySeatChange(a, r)), ["SEAT 12 교대 예약: A → B"]);
  assert.deepEqual(texts(classifySeatChange(a, {...r, instantConfirm: true})), ["SEAT 12 교대 예약: A → B (즉시)"]);
  assert.deepEqual(texts(classifySeatChange(r, a)), ["SEAT 12 교대 취소: B"]);
  assert.deepEqual(texts(classifySeatChange(r, {...a, incomingPerson: "C", incomingPersonUid: "uc"})), ["SEAT 12 교대 예약 변경: B → C"]);
  assert.deepEqual(texts(classifySeatChange(r, seat({person: "B", personUid: "ub"}))), ["SEAT 12 교대 확정: A → B"]);
});

test("Seat: 비상/Break 표시·해제, 추가·삭제, 타이머만 바뀐 건 무시", () => {
  const a = seat({person: "A", personUid: "ua"});
  assert.deepEqual(texts(classifySeatChange(a, {...a, alertKind: "emergency"})), ["SEAT 12 비상 표시"]);
  assert.deepEqual(texts(classifySeatChange({...a, alertKind: "break"}, a)), ["SEAT 12 Break 표시 해제"]);
  assert.deepEqual(texts(classifySeatChange(null, seat())), ["SEAT 12 추가"]);
  assert.deepEqual(texts(classifySeatChange(a, null)), ["SEAT 12 삭제 (A 앉아 있던 자리)"]);
  assert.deepEqual(classifySeatChange(a, {...a, seatedAt: 5, updatedAt: 9, seatHistory: [1]}), []);
});

test("대기: BLOCK·근무 전·근무 시작, 수동 +대기, 근무자 본인 변경은 무시", () => {
  const w = {uid: "ua", name: "A"};
  assert.deepEqual(texts(classifyWaitingChange(w, {...w, blockChecked: true})), ["BLOCK: A"]);
  assert.deepEqual(texts(classifyWaitingChange({...w, blockChecked: true}, w)), ["BLOCK 해제: A"]);
  assert.deepEqual(texts(classifyWaitingChange({...w, preShift: true}, w)), ["근무 시작: A"]);
  assert.deepEqual(texts(classifyWaitingChange(w, {...w, preShift: true})), ["근무 전으로: A"]);
  assert.deepEqual(texts(classifyWaitingChange(null, {uid: "", name: "M"})), ["대기 추가: M"]);
  assert.deepEqual(classifyWaitingChange(null, {uid: "", name: "M", source: "seat_swap_finalized"}), []);
  assert.deepEqual(classifyWaitingChange(w, {...w, preShift: true}, true), []);
});

test("출근 기록: 강제 퇴근·출근/퇴근 시각 수정", () => {
  const b = {name: "A", status: "assigned", checkedInAt: Date.UTC(2026, 11, 12, 1, 0)};
  assert.deepEqual(texts(classifyAttendanceChange(b, {...b, status: "checked_out"})), ["강제 퇴근: A"]);
  assert.deepEqual(texts(classifyAttendanceChange(b, {...b, checkedInAt: Date.UTC(2026, 11, 12, 0, 30)})), ["출근 시각 수정: A 10:00 → 09:30"]);
});

function evt(params, before, after, auth = {}) {
  const mk = (d) => (d ? {exists: true, data: () => structuredClone(d)} : {exists: false, data: () => undefined});
  return {id: `ev${Math.random().toString(36).slice(2)}`, time: new Date().toISOString(), params, authType: "app_user", ...auth, data: {before: mk(before), after: mk(after)}};
}

const audit = () => [...db.docs.entries()].filter(([p]) => p.startsWith(`tournaments/${TID}/ops_audit/`)).map(([, d]) => d);

test("트리거: 운영자 이름과 함께 기록, 서버 쓰기는 교대 확정만", async () => {
  db.docs.clear();
  db.seed("users/op1", {nickname: "김운영"});
  const a = seat({person: "A", personUid: "ua"});
  await fns.auditGlobalSeats.run(evt({tid: TID, seatDocId: "s12"}, seat(), a, {authId: "op1"}));
  let rows = audit();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].byName, "김운영");
  assert.equal(rows[0].text, "SEAT 12 배치: A");
  assert.equal(rows[0].seatId, "s12");

  // 서버(서비스 계정)가 한 일반 쓰기는 남기지 않고, 교대 확정은 "서버"로 남긴다
  const sa = {authType: "service_account", authId: "x@appspot.gserviceaccount.com"};
  await fns.auditGlobalSeats.run(evt({tid: TID, seatDocId: "s12"}, a, {...a, alertKind: "break"}, sa));
  assert.equal(audit().length, 1);
  const r = {...a, incomingPerson: "B", incomingPersonUid: "ub"};
  await fns.auditGlobalSeats.run(evt({tid: TID, seatDocId: "s12"}, r, seat({person: "B", personUid: "ub"}), sa));
  rows = audit();
  assert.equal(rows.length, 2);
  assert.ok(rows.some((x) => x.byServer === true && x.byName === "서버" && /교대 확정/.test(x.text)));
});

test("트리거: 근무자 본인 출퇴근은 안 남기고, 운영자가 바꾼 건 남긴다", async () => {
  db.docs.clear();
  db.seed("users/op2", {displayName: "운영자2"});
  const b = {name: "A", uid: "ua", tournamentId: TID, status: "assigned"};
  await fns.auditDealerAttendance.run(evt({docId: `${TID}__ua`}, b, {...b, status: "checked_out"}, {authId: "ua"}));
  assert.equal(audit().length, 0);
  await fns.auditDealerAttendance.run(evt({docId: `${TID}__ua`}, b, {...b, status: "checked_out"}, {authId: "op2"}));
  assert.deepEqual(audit().map((x) => [x.text, x.byName]), [["강제 퇴근: A", "운영자2"]]);
});

test("쓴 사람을 모르는 이벤트는 남기지 않는다", async () => {
  db.docs.clear();
  await fns.auditGlobalSeats.run(evt({tid: TID, seatDocId: "s12"}, seat(), seat({person: "A"}), {authType: "unknown", authId: ""}));
  assert.equal(audit().length, 0);
});

test("30일 지난 기록 정리", async () => {
  db.docs.clear();
  const now = Date.now();
  db.seed(`tournaments/${TID}`, {name: "T1"});
  db.seed(`tournaments/${TID}/ops_audit/old`, {at: now - 31 * 86400000});
  db.seed(`tournaments/${TID}/ops_audit/new`, {at: now - 86400000});
  assert.equal(await pruneOpsAudit(db, now), 1);
  assert.equal(db.get(`tournaments/${TID}/ops_audit/old`), undefined);
  assert.ok(db.get(`tournaments/${TID}/ops_audit/new`));
});
