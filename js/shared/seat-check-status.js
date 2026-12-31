/**
 * QR 착석 확인 — Seat 하나의 상태 판정 (관리자 캔버스 표시용, 순수 함수).
 *
 * 확인 기록: tournaments/{tid}/seat_checks/{seatDocId} (functions/seat-check.js 가 씀)
 *   { uid, at, forAt, kind: "incoming" | "person" }
 *
 * 누구의 어떤 배치를 확인해야 하나:
 *   - 교대 예약 중(incomingPersonUid): 들어올 사람 · incomingAt 기준 — 5분(공개)부터 기다림, 10분(확정)까지
 *   - 일반 배치: 앉은 사람 · seatedAt 기준 — 5분부터 기다림, 10분까지
 *   - 즉시확인(instantConfirm): 앉은 사람 · seatedAt 기준 — 바로 기다림, 5분까지
 *     (서버가 교대를 확정한 Seat 도 instantConfirm 이 켜진다 — 그 전에 찍었으면 아래 "이어받기"로 인정)
 * 상태: "ok"(찍음) · "waiting"(기한 전, 아직 안 찍음) · "missing"(기한 지남, 안 찍음) · ""(표시 안 함)
 *
 * 기능을 켠 시각(enabledAt) 전에 시작된 배치는 판정하지 않는다 — 켜자마자 앉아 있던 모두가 ⚠ 로 뜨지 않게.
 * 계정 없이 이름만 넣은 사람(uid 없음)은 찍을 수 없으니 판정하지 않는다.
 */
const MIN = 60 * 1000;
export const SEAT_CHECK_REVEAL_MS = 5 * MIN;
export const SEAT_CHECK_DUE_MS = 10 * MIN;
export const SEAT_CHECK_INSTANT_DUE_MS = 5 * MIN;
/** 교대 확정 시각(seatedAt)이 교대 시작(forAt)에서 이 안이면 확정 전에 찍은 확인을 이어받는다 */
const SWAP_CARRY_MAX_MS = SEAT_CHECK_DUE_MS + 5 * MIN;

function str(v) {
  return String(v ?? "").trim();
}

function ms(v) {
  if (!v) return 0;
  if (typeof v === "number") return v;
  if (typeof v.toMillis === "function") return v.toMillis();
  if (typeof v === "object" && Number.isFinite(v.seconds)) return v.seconds * 1000;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function isEmpty(name) {
  const v = str(name);
  return !v || v === "비어있음";
}

/** 이 Seat 에서 지금 확인받아야 할 사람과 시간 구간 — 없으면 null */
export function seatCheckTarget(seat = {}) {
  if (!isEmpty(seat.incomingPerson)) {
    const uid = str(seat.incomingPersonUid);
    const startAt = ms(seat.incomingAt);
    if (!uid || !startAt) return null;
    return { uid, kind: "incoming", startAt, revealAt: startAt + SEAT_CHECK_REVEAL_MS, dueAt: startAt + SEAT_CHECK_DUE_MS };
  }
  if (isEmpty(seat.person)) return null;
  const uid = str(seat.personUid);
  const startAt = ms(seat.seatedAt);
  if (!uid || !startAt) return null;
  if (seat.instantConfirm === true) {
    return { uid, kind: "person", startAt, revealAt: startAt, dueAt: startAt + SEAT_CHECK_INSTANT_DUE_MS };
  }
  return { uid, kind: "person", startAt, revealAt: startAt + SEAT_CHECK_REVEAL_MS, dueAt: startAt + SEAT_CHECK_DUE_MS };
}

/** 확인 기록이 지금 배치에 대한 것인지 */
export function seatCheckMatches(target, check) {
  if (!target || !check || str(check.uid) !== target.uid) return false;
  const forAt = ms(check.forAt);
  if (forAt && forAt === target.startAt) return true;
  // 교대 예약 중에 찍고 → 서버가 확정하며 seatedAt 을 새로 찍은 경우
  if (target.kind === "person" && check.kind === "incoming" && forAt) {
    const gap = target.startAt - forAt;
    return gap >= 0 && gap <= SWAP_CARRY_MAX_MS;
  }
  return false;
}

/**
 * @returns {{ state: ""|"ok"|"waiting"|"missing", at?: number, dueAt?: number }}
 */
export function getSeatCheckStatus(seat, check, { enabledAt = 0, now = Date.now() } = {}) {
  const enabled = ms(enabledAt);
  if (!enabled) return { state: "" };
  const target = seatCheckTarget(seat);
  if (!target || target.startAt < enabled) return { state: "" };
  if (seatCheckMatches(target, check)) return { state: "ok", at: ms(check.at) };
  if (now < target.revealAt) return { state: "" };
  if (now < target.dueAt) return { state: "waiting", dueAt: target.dueAt };
  return { state: "missing", dueAt: target.dueAt };
}
