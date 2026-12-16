/** 좌석 시간 표시 — 앉은 시간 색·글자, 배치 직후 깜빡임, 교대 예정 표시, 교대 직후 유예 (utils.js 에서 분리) */
import { SEAT_SWAP_REVEAL_DELAY_MS, SEAT_SWAP_SETTLE_MS } from "../shared/seat-notification-push.js";
import { isEmptyPerson, toMillis } from "./utils.js";

const MIN = 60 * 1000;
const TH_30 = 30 * MIN;
const TH_60 = 60 * MIN;
const TH_90 = 90 * MIN;

export function timerClass(ms) {
  if (ms < TH_30) return "t-green";
  if (ms < TH_60) return "t-yellow";
  if (ms < TH_90) return "t-orange";
  return "t-red";
}

export function fmtElapsed(ms) {
  const totalSec = Math.floor(Math.max(0, ms) / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

const CONFIRM_RECENT_MS = SEAT_SWAP_SETTLE_MS;
const CONFIRM_BLINK_START_MS = SEAT_SWAP_REVEAL_DELAY_MS;
const CONFIRM_BLINK_INTERVAL_MS = 15 * 1000;

/**
 * "배치확인" 이후 5~10분 구간 색 반전(15초 간격) — seatedAt(배치확인 시각) 기준.
 * isRecent: 다음 칸에 seat 번호를 보여줄지(0~10분). isBlinkOn: 지금 이 순간 반전 표시할지.
 */
export function getSeatConfirmHighlightState(seatedAtMs, nowMs = Date.now()) {
  const seatedAt = Number(seatedAtMs) || 0;
  if (!seatedAt) return { isRecent: false, isBlinkPhase: false, isBlinkOn: false };
  const elapsed = nowMs - seatedAt;
  const isRecent = elapsed >= 0 && elapsed < CONFIRM_RECENT_MS;
  const isBlinkPhase = elapsed >= CONFIRM_BLINK_START_MS && elapsed < CONFIRM_RECENT_MS;
  const isBlinkOn = isBlinkPhase && Math.floor(elapsed / CONFIRM_BLINK_INTERVAL_MS) % 2 === 0;
  return { isRecent, isBlinkPhase, isBlinkOn };
}

/**
 * PC 캔버스/Seat 목록 — 좌석 하나에 이름을 하나만 보여줄 때의 표시 상태.
 *
 * 스왑(seat.incomingPerson 있음 — 실제 occupant인 seat.person은 finalize 전까지 안 바뀜):
 * admin: 0~5분 다음(새로 올 사람) 이름 흰색 강조 → 5~10분 15초 간격으로 다음(흰색)·현재
 * (검은색, 실제 occupant인 seat.person) 이름 교대 → 10분 지나면(곧 finalize) 새 사람으로 정착.
 * 근무자: 공개 시점(REVEAL, 5분) 전까지는 기존 occupant(seat.person) 그대로, 강조 없음 —
 * 5분부터는 admin과 동일하게 반전 시작.
 *
 * 빈 좌석에 새로 배치(스왑 아님, incomingPerson 없음): seatedAt 기준으로 0~5분 즉시 강조
 * (admin) / 근무자는 5분부터 공개, 10분 이후 정착 — previousPerson 개념 없이 이름 하나만 반전.
 */
export function resolveSeatSwapDisplay(seat = {}, nowMs = Date.now(), { isAdminView = true } = {}) {
  const incomingName = String(seat?.incomingPerson || "").trim();
  const currentName = String(seat?.person || "").trim();
  const seatedAt = toMillis(seat?.seatedAt);
  const incomingAt = toMillis(seat?.incomingAt);

  // 즉시확인("instantConfirm") — 예약 없이 이미 다 공개된 배정이라 "방금 확정됨" 강조
  // (흰색/블링크/교대 5분 전 배너)를 띄울 이유가 없다. 곧바로 정착된 상태로 보여준다.
  if (seat?.instantConfirm === true) {
    return { name: currentName, highlight: false, timeBasisMs: seatedAt };
  }

  if (!isEmptyPerson(incomingName)) {
    const { isRecent, isBlinkPhase, isBlinkOn } = getSeatConfirmHighlightState(incomingAt, nowMs);
    // 교대 구간(10분)이 끝나 실제로 자리를 넘겨받은 상태 — 서버 확정(1분 주기)을 기다리지 않고
    // 넘겨받은 시각(incomingAt + 10분)부터 새 딜러 시간을 센다. 서버도 같은 시각을 seatedAt 으로
    // 기록하므로 확정되는 순간 시간·색이 튀지 않는다.
    if (!isRecent) {
      return { name: incomingName, highlight: false, timeBasisMs: incomingAt + CONFIRM_RECENT_MS };
    }
    if (!isAdminView && !isBlinkPhase) {
      // 근무자 화면: 공개 시점(REVEAL) 전에는 교대 확정 대기 사실 자체를 숨긴다 —
      // 실제 occupant(currentName)는 아직 그대로이므로 그걸 보여준다.
      return { name: currentName, highlight: false, timeBasisMs: seatedAt };
    }
    // 이름이 incomingName↔currentName으로 15초마다 바뀌는 동안, 옆의 경과 시간도 지금
    // 보여주는 사람 기준으로 같이 바뀌어야 한다 — 안 그러면 새로 올 사람 이름에 기존
    // 점유자의(훨씬 긴) 착석 시간이 그대로 붙어 보여서 혼란을 준다.
    if (!isBlinkPhase) return { name: incomingName, highlight: true, timeBasisMs: incomingAt };
    return isBlinkOn
      ? { name: incomingName, highlight: true, timeBasisMs: incomingAt }
      : { name: currentName, highlight: false, timeBasisMs: seatedAt };
  }

  const { isRecent, isBlinkPhase, isBlinkOn } = getSeatConfirmHighlightState(seatedAt, nowMs);
  if (!isRecent) return { name: currentName, highlight: false, timeBasisMs: seatedAt };
  if (!isAdminView && !isBlinkPhase) return { name: "", highlight: false, timeBasisMs: seatedAt };
  if (!isBlinkPhase) return { name: currentName, highlight: true, timeBasisMs: seatedAt };
  return { name: currentName, highlight: isBlinkOn, timeBasisMs: seatedAt };
}

/** seat의 previousPerson(스왑으로 밀려난 이전 occupant)이 이 사람인지 */
export function seatMatchesPreviousPerson(s, person = {}) {
  const uid = String(person?.uid || "").trim();
  const name = String(person?.name || "").trim();
  const prevPerson = String(s?.previousPerson || "").trim();
  if (isEmptyPerson(prevPerson)) return false;
  const prevUid = String(s?.previousPersonUid || "").trim();
  if (uid && prevUid) return prevUid === uid;
  return !uid && !prevUid && prevPerson === name;
}

/**
 * 스왑으로 밀려났지만 아직 교대 전환 구간(=이 사람이 "현재" 칸에 계속 보이는 구간)이라
 * 대기 목록에서는 아직 숨겨야 하는 사람인지 — admin이 실수로 이 사람을 다시 배치하는 것 방지.
 */
export function isPersonInPostSwapGrace(seats = [], person = {}) {
  return (seats || []).some((s) => {
    // 좌석이 지금 실제로 비어 있으면 "스왑 전환 중"일 수 없다 — previousPerson 필드가
    // (예: 비우기 직후 한 틱 정도) 남아있어도 여기서 절대 걸리지 않게 방어한다.
    if (isEmptyPerson(String(s?.person || "").trim())) return false;
    if (!seatMatchesPreviousPerson(s, person)) return false;
    return getSeatConfirmHighlightState(toMillis(s.seatedAt)).isRecent;
  });
}
