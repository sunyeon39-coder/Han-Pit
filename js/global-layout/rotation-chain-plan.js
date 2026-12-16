/**
 * 로테이션 체인 계산 (읽기 전용) — 어느 체인의 몇 번째 Seat 인지, 교대를 넣으면 누가 어디로 밀리는지,
 * 화면에 보여 줄 미리보기. 계산 규칙은 서버(finalizeIncomingSeatSwaps)와 같다. (rotation-chain.js 에서 분리)
 */
import { GL } from "./state.js";
import { seatAlertKind } from "../shared/seat-alert.js";
import { isEmptyPerson, seatCanvasDigitsOnly, toMillis } from "./utils.js";
import { getRotationConfig } from "./rotation-chain-config.js";

/* ---------------- 체인 계산 ---------------- */

export function seatById(seatId, seats = GL.globalSeats) {
  const sid = String(seatId || "").trim();
  return (seats || []).find((s) => String(s?.seatId || "").trim() === sid) || null;
}

export function seatLabelText(s) {
  return `SEAT ${seatCanvasDigitsOnly(s?.label, s?.no)}`;
}

/** 켜져 있는 체인 중 이 Seat 가 들어 있는 것 — { chainId, chain, index } */
export function findActiveChainForSeat(seatId) {
  const cfg = getRotationConfig();
  if (!cfg.enabled) return null;
  const sid = String(seatId || "").trim();
  // 지운 Seat 은 체인 설정에 남아 있어도 건너뛴다 — 안 그러면 그 자리에서 밀어내기가 조용히 멈춘다
  const live = new Set((GL.globalSeats || []).map((x) => String(x?.seatId || "").trim()).filter(Boolean));
  for (const [chainId, chain] of Object.entries(cfg.chains || {})) {
    if (!chain || chain.enabled === false || chain.blocked === true) continue;
    const ids = (Array.isArray(chain.seatIds) ? chain.seatIds.map((x) => String(x || "").trim()) : []).filter(
      (x) => !live.size || live.has(x)
    );
    const index = ids.indexOf(sid);
    if (index >= 0) return { chainId, chain, index, seatIds: ids };
  }
  return null;
}

/**
 * headSeatId 의 현재 점유자부터 successorIds 순서로 밀었을 때의 결과 (서버와 같은 규칙).
 * → { moves: [{ seat, name, uid, email }], rest: { name, uid, email } | null }
 */
export function simulateChain(headSeatId, successorIds = [], seats = GL.globalSeats) {
  const head = seatById(headSeatId, seats);
  const headName = String(head?.person || "").trim();
  if (!head || isEmptyPerson(headName)) return { moves: [], rest: null };
  let carry = { name: headName, uid: String(head.personUid || "").trim(), email: String(head.personEmail || "").trim() };
  const moves = [];
  for (const sid of successorIds) {
    if (!carry) break;
    const s = seatById(sid, seats);
    if (!s) break;
    // 다음 교대 지점(예약 또는 임시 배치)에서 멈춤 — 거기 앞 사람이 휴식
    if (!isEmptyPerson(String(s.incomingPerson || "").trim())) break;
    // 비상/Break 표시 중인 Seat 은 사람이 판단할 자리 — 밀어 넣지 않고 그 앞에서 멈춘다
    if (seatAlertKind(s)) break;
    if (GL.pendingSeatAssignments?.has(String(sid))) break;
    moves.push({ seat: s, ...carry });
    const occ = String(s.person || "").trim();
    carry = isEmptyPerson(occ)
      ? null
      : { name: occ, uid: String(s.personUid || "").trim(), email: String(s.personEmail || "").trim() };
  }
  return { moves, rest: carry };
}

/** 이 Seat 에 교대를 넣으면 체인이 동작하는지 + 그 결과 (임시 배치 미리보기용) */
/**
 * 이 Seat 뒤로 밀 범위 — 같은 체인에 교대가 여러 군데 들어가면 각 교대 지점은 "다음 교대 지점 바로
 * 앞"까지만 민다(그 앞 Seat 딜러가 휴식). 예) 1·2·3·4 에서 1·3 에 교대 → 1→2, 2 휴식 / 3→4, 4 휴식.
 * 다음 교대 지점 = 임시 배치 중이거나 이미 교대 예약(incomingPerson)이 걸린 Seat.
 * 범위를 계획에 잘라서 저장하므로, 서버가 두 교대를 어떤 순서로 확정해도 결과가 같다.
 */
function isInjectionPoint(sid) {
  if (GL.pendingSeatAssignments?.has(sid)) return true;
  const s = seatById(sid);
  if (!s) return false;
  // 비상/Break 표시 Seat 도 체인을 끊는다(그 Seat 과 뒤는 이번 밀어내기에서 빠짐)
  return !isEmptyPerson(String(s.incomingPerson || "").trim()) || Boolean(seatAlertKind(s));
}

export function planChainForStaging(seatId) {
  const found = findActiveChainForSeat(seatId);
  if (!found) return null;
  const after = found.seatIds.slice(found.index + 1);
  const cut = after.findIndex((sid) => isInjectionPoint(sid));
  const successorIds = cut >= 0 ? after.slice(0, cut) : after;
  if (!successorIds.length) return null;
  const head = seatById(seatId);
  if (!head || isEmptyPerson(String(head.person || "").trim())) return null; // 빈 Seat 은 밀 사람이 없다
  const sim = simulateChain(seatId, successorIds);
  if (!sim.moves.length) return null;
  return { chainId: found.chainId, chainName: String(found.chain.name || ""), successorIds, ...sim };
}

export function describeChainPlan(plan) {
  if (!plan) return "";
  const parts = plan.moves.map((m) => `${m.name}→${seatLabelText(m.seat)}`);
  if (plan.rest) parts.push(`${plan.rest.name} 휴식`);
  return parts.join(", ");
}

/** 확정 대기 중인(배치확인 끝난) 체인 계획이 유효한지 */
function activePlanSuccessors(seat) {
  const rc = seat?.rotationChain;
  if (!rc || typeof rc !== "object" || !Array.isArray(rc.seats)) return null;
  const incomingName = String(seat.incomingPerson || "").trim();
  if (isEmptyPerson(incomingName)) return null;
  if (String(rc.forIncomingName || "").trim() !== incomingName) return null;
  if (Number(rc.forIncomingAt || 0) !== toMillis(seat.incomingAt)) return null;
  return rc.seats.map((x) => String(x?.seatId || "").trim()).filter(Boolean);
}

/**
 * 화면 표시용 — 지금 예정된 체인 이동 전부 (임시 배치 + 배치확인 후 확정 대기).
 * → [{ headSeatId, kind: "pending"|"planned", incomingAt, moves, rest }]
 */
export function listChainPreviews({ includePending = true } = {}) {
  const out = [];
  const seats = GL.globalSeats || [];
  for (const s of seats) {
    const succ = activePlanSuccessors(s);
    if (!succ?.length) continue;
    const sim = simulateChain(s.seatId, succ, seats);
    if (!sim.moves.length) continue;
    out.push({ headSeatId: String(s.seatId), kind: "planned", incomingAt: toMillis(s.incomingAt), ...sim });
  }
  if (includePending && GL.pendingSeatAssignments?.size) {
    for (const [sid] of GL.pendingSeatAssignments.entries()) {
      const plan = planChainForStaging(sid);
      if (plan) out.push({ headSeatId: sid, kind: "pending", incomingAt: 0, moves: plan.moves, rest: plan.rest });
    }
  }
  return out;
}

/** 이 Seat 에 붙일 미리보기 라벨 — "← 홍길동" (+ " · 김철수 휴식") */
export function chainPreviewLabelForSeat(seatId, previews = null) {
  const sid = String(seatId || "").trim();
  for (const p of previews || listChainPreviews()) {
    const idx = p.moves.findIndex((m) => String(m.seat?.seatId || "") === sid);
    if (idx < 0) continue;
    const isLast = idx === p.moves.length - 1;
    const restTxt = isLast && p.rest ? ` · ${p.rest.name} 휴식` : "";
    return { text: `← ${p.moves[idx].name}${restTxt}`, kind: p.kind };
  }
  return null;
}
