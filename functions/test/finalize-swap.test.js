/**
 * finalizeIncomingSeatSwaps (교대 확정 + 밀어내기 체인) 테스트 — 메모리 Firestore 로 실제 핸들러를 돌린다.
 * 실행: node --test functions/test/   (배포 전 firebase.json predeploy 에서도 자동 실행)
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const {FakeDb, installFakeAdmin} = require("./fake-firestore");

const db = new FakeDb();
installFakeAdmin(db);
const fns = require("../index.js");

const TID = "T1";
const SEATS = `tournaments/${TID}/global_seats`;
const SETTLE = 10 * 60 * 1000;
const run = () => fns.finalizeIncomingSeatSwaps.run({});

function reset() {
  db.docs.clear();
}

function seat(id, person, extra = {}) {
  const uid = person ? `u_${person}` : "";
  db.seed(`${SEATS}/${id}`, {
    seatId: id,
    label: id,
    person: person || "비어있음",
    personUid: uid,
    personEmail: "",
    status: person ? "occupied" : "empty",
    seatedAt: Date.now() - 60 * 60 * 1000,
    ...extra
  });
}

function incoming(name, minutesAgo) {
  return {incomingPerson: name, incomingPersonUid: `u_${name}`, incomingPersonEmail: "", incomingAt: Date.now() - minutesAgo * 60 * 1000};
}

test("일반 교대: 10분 지나면 들어오는 사람이 앉고 기존 사람은 대기로", async () => {
  reset();
  const inc = incoming("B", 11);
  seat("S1", "A", inc);
  await run();

  const s1 = db.get(`${SEATS}/S1`);
  assert.equal(s1.person, "B");
  assert.equal(s1.personUid, "u_B");
  assert.equal(s1.instantConfirm, true);
  assert.equal(s1.incomingPerson, undefined);
  assert.equal(s1.incomingAt, undefined);
  assert.equal(s1.seatedAt, inc.incomingAt + SETTLE, "착석 시각 = 배치확인 + 10분 (크론 지연과 무관)");
  assert.equal(s1.seatHistory.at(-1).person, "A");
  assert.equal(s1.seatHistory.at(-1).reason, "replace");

  const w = db.get(`tournaments/${TID}/global_waiting/w_u_A`);
  assert.ok(w, "A 가 대기 행으로");
  assert.equal(w.joinedAt, inc.incomingAt + SETTLE);
  assert.equal(w.carryOverConfirmAt, null);
  assert.equal(db.get(`dealer_attendance/${TID}__u_A`).status, "waiting");
  assert.equal(db.get(`dealer_attendance/${TID}__u_B`).status, "assigned");
  assert.equal(db.get("layout_notifications/u_A").type, "seat_cleared");
});

test("교대 예정인 사람이 이미 그 Seat 에 앉아 있으면 예약만 지우고 대기로 보내지 않는다", async () => {
  reset();
  const before = Date.now() - 60 * 60 * 1000;
  seat("S1", "A", {...incoming("A", 11), seatedAt: before});
  await run();
  const s1 = db.get(`${SEATS}/S1`);
  assert.equal(s1.person, "A");
  assert.equal(s1.seatedAt, before, "착석 시각 그대로");
  assert.equal(s1.incomingPerson, undefined);
  assert.equal(s1.incomingAt, undefined);
  assert.equal(db.get(`tournaments/${TID}/global_waiting/w_u_A`), undefined, "대기로 안 감");
});

test("아직 10분 안 됐으면 아무것도 안 바뀐다", async () => {
  reset();
  seat("S1", "A", incoming("B", 9));
  await run();
  const s1 = db.get(`${SEATS}/S1`);
  assert.equal(s1.person, "A");
  assert.equal(s1.incomingPerson, "B");
  assert.equal(db.get(`tournaments/${TID}/global_waiting/w_u_A`), undefined);
});

test("나가는 사람이 다른 좌석에도 앉아 있으면 대기로 보내지 않는다", async () => {
  reset();
  seat("S1", "A", incoming("B", 11));
  seat("S9", "A");
  await run();
  assert.equal(db.get(`${SEATS}/S1`).person, "B");
  assert.equal(db.get(`tournaments/${TID}/global_waiting/w_u_A`), undefined);
  assert.equal(db.get(`dealer_attendance/${TID}__u_A`).status, "assigned");
});

function chainPlan(inc, seatIds, extra = {}) {
  return {
    rotationChain: {
      forIncomingAt: inc.incomingAt,
      forIncomingName: inc.incomingPerson,
      seats: seatIds.map((id) => ({path: `${SEATS}/${id}`, seatId: id})),
      ...extra
    }
  };
}

test("밀어내기 체인: 한 칸씩 밀리고 끝 사람만 대기로", async () => {
  reset();
  const inc = incoming("B", 11);
  seat("S1", "A", {...inc, ...chainPlan(inc, ["S2", "S3"])});
  seat("S2", "C");
  seat("S3", "D");
  await run();

  assert.equal(db.get(`${SEATS}/S1`).person, "B");
  assert.equal(db.get(`${SEATS}/S1`).rotationChain, undefined);
  assert.equal(db.get(`${SEATS}/S2`).person, "A");
  assert.equal(db.get(`${SEATS}/S3`).person, "C");
  assert.equal(db.get(`${SEATS}/S3`).seatHistory.at(-1).person, "D");
  assert.equal(db.get(`tournaments/${TID}/global_waiting/w_u_A`), undefined, "A 는 대기로 가지 않음");
  assert.equal(db.get(`tournaments/${TID}/global_waiting/w_u_C`), undefined);
  assert.ok(db.get(`tournaments/${TID}/global_waiting/w_u_D`), "끝에서 밀려난 D 만 대기");
  assert.equal(db.get(`dealer_attendance/${TID}__u_D`).status, "waiting");
  assert.equal(db.get(`dealer_attendance/${TID}__u_A`).status, "assigned");
  const nA = db.get("layout_notifications/u_A");
  assert.equal(nA.type, "seat_assigned");
  assert.equal(nA.seatId, "S2");
  assert.equal(db.get("layout_notifications/u_C").seatId, "S3");
});

test("밀어내기 체인: 밀리는 사람은 근무 시작 시각(seatedAt)을 그대로 가지고 간다", async () => {
  reset();
  const inc = incoming("B", 11);
  const tA = Date.now() - 75 * 60 * 1000;
  const tC = Date.now() - 40 * 60 * 1000;
  seat("S1", "A", {...inc, ...chainPlan(inc, ["S2", "S3"]), seatedAt: tA});
  seat("S2", "C", {seatedAt: tC});
  seat("S3", "D");
  await run();

  assert.equal(db.get(`${SEATS}/S2`).person, "A");
  assert.equal(db.get(`${SEATS}/S2`).seatedAt, tA, "A 는 S1 에서의 시작 시각 그대로");
  assert.equal(db.get(`${SEATS}/S3`).seatedAt, tC, "C 는 S2 에서의 시작 시각 그대로");
  assert.ok(Date.now() - db.get(`${SEATS}/S1`).seatedAt < 2 * 60 * 1000, "새로 들어온 B 는 지금부터");
  assert.equal(db.get(`${SEATS}/S2`).seatHistory.at(-1).seatedAt, tC, "S2 이력의 C 는 원래 시각");
});

test("밀어내기 체인: 빈 좌석을 만나면 거기서 멈추고 아무도 대기로 안 간다", async () => {
  reset();
  const inc = incoming("B", 11);
  seat("S1", "A", {...inc, ...chainPlan(inc, ["S2", "S3"])});
  seat("S2", "");
  seat("S3", "D");
  await run();
  assert.equal(db.get(`${SEATS}/S2`).person, "A");
  assert.equal(db.get(`${SEATS}/S3`).person, "D", "빈 좌석 다음은 그대로");
  assert.equal(db.get(`tournaments/${TID}/global_waiting/w_u_A`), undefined);
  assert.equal(db.get(`tournaments/${TID}/global_waiting/w_u_D`), undefined);
});

test("밀어내기 체인: 비상/Break 좌석이나 교대 예약 좌석은 건너뛰지 않고 거기서 끝 → 남은 사람 대기", async () => {
  for (const blocker of [{alertKind: "emergency"}, {alertKind: "break"}, incoming("X", 1)]) {
    reset();
    const inc = incoming("B", 11);
    seat("S1", "A", {...inc, ...chainPlan(inc, ["S2"])});
    seat("S2", "C", blocker);
    await run();
    assert.equal(db.get(`${SEATS}/S1`).person, "B");
    assert.equal(db.get(`${SEATS}/S2`).person, "C", `막힌 좌석은 그대로 (${JSON.stringify(blocker).slice(0, 40)})`);
    assert.ok(db.get(`tournaments/${TID}/global_waiting/w_u_A`), "밀려날 곳이 없으니 A 는 대기");
  }
});

test("예전(다른 예약용) 체인 계획은 무시하고 일반 교대로", async () => {
  reset();
  const inc = incoming("B", 11);
  seat("S1", "A", {...inc, ...chainPlan({...inc, incomingAt: inc.incomingAt - 60000}, ["S2"])});
  seat("S2", "C");
  await run();
  assert.equal(db.get(`${SEATS}/S1`).person, "B");
  assert.equal(db.get(`${SEATS}/S1`).rotationChain, undefined, "남은 계획은 지운다");
  assert.equal(db.get(`${SEATS}/S2`).person, "C");
  assert.ok(db.get(`tournaments/${TID}/global_waiting/w_u_A`));
});

test("다른 대회 좌석 경로가 체인에 섞여 있으면 무시", async () => {
  reset();
  const inc = incoming("B", 11);
  seat("S1", "A", {...inc, rotationChain: {forIncomingAt: inc.incomingAt, forIncomingName: "B", seats: [{path: "tournaments/OTHER/global_seats/Z", seatId: "Z"}]}});
  db.seed("tournaments/OTHER/global_seats/Z", {person: "Q", personUid: "u_Q", status: "occupied"});
  await run();
  assert.equal(db.get("tournaments/OTHER/global_seats/Z").person, "Q");
  assert.ok(db.get(`tournaments/${TID}/global_waiting/w_u_A`));
});

test("즉시확인 체인: 서버가 확정하면 TV 용 instantChain 기록을 남긴다", async () => {
  reset();
  const inc = incoming("B", 11);
  seat("S1", "A", {...inc, ...chainPlan(inc, ["S2"], {immediate: true, chainId: "c1"})});
  seat("S2", "C");
  await run();
  const ic = db.get(`${SEATS}/S1`).instantChain;
  assert.ok(ic);
  assert.equal(ic.start, "B");
  assert.deepEqual(ic.seatIds, ["S1", "S2"]);
  assert.equal(ic.rest, "C");
});

test("계정 없는(이름만) 사람은 이름 기반 대기 문서로", async () => {
  reset();
  const inc = incoming("B", 11);
  seat("S1", "A", {...inc, personUid: ""});
  await run();
  assert.ok(db.get(`tournaments/${TID}/global_waiting/w_manual_A`));
  assert.equal(db.get(`dealer_attendance/${TID}__`), undefined);
});

test("스케줄러가 돌 때마다 서버 생존 신호를 남긴다", async () => {
  reset();
  const before = Date.now();
  await run();
  const hb = db.get("layout_shared/serverHeartbeat");
  assert.ok(hb && hb.finalizeSwapsAt >= before);
});

test("교대로 나가는 사람에게 숨어 있던 '근무 전' 출근 행이 있어도 대기로 간다 (preShift 끔)", async () => {
  reset();
  seat("S1", "A", incoming("B", 11));
  // A 가 앉아 있는 동안 출근하기를 다시 눌러 생긴, 화면에선 숨어 있던 근무 전 행
  db.seed(`tournaments/${TID}/global_waiting/w_u_A`, {uid: "u_A", name: "A", source: "checkin", preShift: true, preShiftAt: 1});
  await run();
  const w = db.get(`tournaments/${TID}/global_waiting/w_u_A`);
  assert.equal(w.preShift, false);
  assert.equal(w.preShiftAt, null);
  assert.equal(w.source, "seat_swap_finalized");
});

test("밀어내기 체인 끝 사람도 근무 전 표시가 남지 않는다", async () => {
  reset();
  const inc = incoming("B", 11);
  seat("S1", "A", {...inc, ...chainPlan(inc, ["S2"])});
  seat("S2", "C");
  db.seed(`tournaments/${TID}/global_waiting/w_u_C`, {uid: "u_C", name: "C", source: "checkin", preShift: true});
  await run();
  assert.equal(db.get(`tournaments/${TID}/global_waiting/w_u_C`).preShift, false);
});

test("교대 예약 중 나가는 사람이 이미 퇴근했으면 대기로 되살리지 않는다 (출석도 퇴근 유지)", async () => {
  reset();
  seat("S1", "A", incoming("B", 11));
  db.seed(`dealer_attendance/${TID}__u_A`, {uid: "u_A", status: "checked_out", checkedOutAt: Date.now() - 60000});
  await run();
  assert.equal(db.get(`${SEATS}/S1`).person, "B", "교대는 그대로 확정");
  assert.equal(db.get(`tournaments/${TID}/global_waiting/w_u_A`), undefined, "대기 행 안 만듦");
  assert.equal(db.get(`dealer_attendance/${TID}__u_A`).status, "checked_out");
});

test("밀어내기 체인 끝 사람이 이미 퇴근했으면 대기로 안 간다", async () => {
  reset();
  const inc = incoming("B", 11);
  seat("S1", "A", {...inc, ...chainPlan(inc, ["S2"])});
  seat("S2", "C");
  db.seed(`dealer_attendance/${TID}__u_C`, {uid: "u_C", status: "checked_out"});
  await run();
  assert.equal(db.get(`tournaments/${TID}/global_waiting/w_u_C`), undefined);
  assert.equal(db.get(`dealer_attendance/${TID}__u_C`).status, "checked_out");
});
