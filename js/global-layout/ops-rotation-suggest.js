/** 교대 추천 계산 (읽기 전용) — 빈 Seat/오래 앉은 Seat 과 오래 기다린 대기자를 짝짓는다 */
import { GL } from "./state.js";
import { isUnassignedSeat } from "./unassigned-seat.js";
import { isEmptyPerson, getGlobalSeatSeatedAtMs, isPersonInPostSwapGrace } from "./utils.js";
import { getCurrentTournamentWaiting, partitionWaitingForMobileDisplay, getWaitingDisplayStartMs } from "./waiting.js";
import { getRemoteStagedForSeat, getRemoteStagedForWaiting } from "./remote-staged-seats.js";
import { seatAlertKind } from "../shared/seat-alert.js";
import { planChainForStaging, findActiveChainForSeat, getRotationConfig, getBlockedSeatIds } from "./rotation-chain.js";
import { dealerGamesOf, requiredGameForSeat } from "./dealer-games.js";

/** 켜져 있는 로테이션 체인이 하나라도 있는지 */
export function hasActiveRotationChains() {
  const cfg = getRotationConfig();
  if (!cfg.enabled) return false;
  return Object.values(cfg.chains || {}).some(
    (c) => c && c.enabled !== false && c.blocked !== true && Array.isArray(c.seatIds) && c.seatIds.length > 1
  );
}

/** 지금 상태로 추천 목록 계산 — [{ seat, waiting, kind: "fill"|"swap", seatedMs, waitMs }] */
export function computeRotationSuggestions(nowMs = Date.now(), { fill = true, swap = true, rotation = false } = {}) {
  const seats = Array.isArray(GL.globalSeats) ? GL.globalSeats : [];
  const pendingWids = new Set(
    [...GL.pendingSeatAssignments.values()].map((p) => String(p?.waiting?.id || "").trim()).filter(Boolean)
  );

  const { normal } = partitionWaitingForMobileDisplay(getCurrentTournamentWaiting());
  const waiting = normal.filter((w) => {
    const wid = String(w?.id || "").trim();
    if (!wid || pendingWids.has(wid)) return false;
    if (getRemoteStagedForWaiting(wid).length) return false;
    return !isPersonInPostSwapGrace(seats, { uid: w.uid, name: w.name });
  });

  const blocked = getBlockedSeatIds(); // 블락된 체인 테이블 — 지금 안 쓰는 자리
  const usable = seats.filter((s) => {
    if (isUnassignedSeat(s)) return false; // 이벤트 미지정(회색) Seat
    const sid = String(s?.seatId || "").trim();
    if (!sid) return false;
    if (blocked.has(sid)) return false;
    if (GL.pendingSeatAssignments.has(sid)) return false;
    if (getRemoteStagedForSeat(sid).length) return false;
    if (!isEmptyPerson(String(s?.incomingPerson || "").trim())) return false; // 이미 교대 예정
    if (seatAlertKind(s)) return false; // 비상/Break 표시 중인 좌석은 사람이 판단
    return true;
  });

  const seatedMsOf = (s) => nowMs - (getGlobalSeatSeatedAtMs(s) || nowMs);
  const isSeated = (s) => !isEmptyPerson(String(s?.person || "").trim());

  const rotationActive = hasActiveRotationChains();
  const rotationMode = rotation && rotationActive;

  // 빈 Seat 채우기 (새 스탠바이)
  //  - 기본: 체인 안이든 밖이든 빈 Seat 에 바로
  //  - 로테이션 체크 시: 비어 있는 ▶ 시작 Seat 에만 (체인 중간·체인 밖 빈 자리는 건드리지 않는다)
  const empty = usable
    .filter((s) => !isSeated(s))
    .filter((s) => !rotationMode || findActiveChainForSeat(String(s.seatId || "").trim())?.index === 0)
    .sort((a, b) => String(a.label ?? a.no ?? "").localeCompare(String(b.label ?? b.no ?? ""), "ko", { numeric: true }))
    .map((s) => ({ s, seatedMs: 0, plan: null }));

  // 교대
  //  - 기본: 오래 앉은 Seat 순 (체인 무관, 예전 그대로)
  //  - 로테이션 체크 시: 로테이션 체인의 ▶ 시작 Seat 에서만 교대 (밀어내기로 체인 전체가 돈다)
  const longSeated = usable
    .filter(isSeated)
    .filter((s) => !rotationMode || findActiveChainForSeat(String(s.seatId || "").trim())?.index === 0)
    .map((s) => {
      const plan = rotationMode ? planChainForStaging(String(s.seatId || "").trim()) : null;
      // 시작 Seat 끼리의 순서: 이번에 움직이는 사람 중 가장 오래 앉은 시간
      const moved = plan ? plan.moves.map((m) => m.seat).filter(isSeated) : [];
      return { s, seatedMs: Math.max(seatedMsOf(s), ...moved.map(seatedMsOf)), plan };
    })
    .sort((a, b) => b.seatedMs - a.seatedMs);
  const doSwap = rotationMode || swap;

  // 게임 태그 짝짓기
  //  1) 게임 테이블(PLO 등 카드) Seat 먼저 — 그 게임 태그가 있는 대기자 중 오래 기다린 사람
  //  2) 일반 Seat — 태그 없는 대기자 먼저, 모자랄 때만 태그 있는 대기자
  //     → 대기자가 Seat(체인 ▶ 시작 테이블)보다 많으면 남는 사람은 태그 있는 사람이 되어
  //       게임 테이블용으로 대기에 남는다(교대에 넣지 않음)
  //  "태그 있음"은 지금 배치도에 실제로 있는 게임 테이블의 게임 기준(없는 게임 태그는 일반 취급)
  const activeGames = new Set(seats.map((s) => requiredGameForSeat(s)).filter(Boolean));
  const isReserved = (w) => dealerGamesOf(w).some((g) => activeGames.has(g));
  const used = new Set();
  const pick = (seat) => {
    const need = requiredGameForSeat(seat);
    if (need) {
      for (let i = 0; i < waiting.length; i += 1) {
        if (!used.has(i) && dealerGamesOf(waiting[i]).includes(need)) return i;
      }
      return -1;
    }
    for (let i = 0; i < waiting.length; i += 1) {
      if (!used.has(i) && !isReserved(waiting[i])) return i;
    }
    for (let i = 0; i < waiting.length; i += 1) {
      if (!used.has(i)) return i;
    }
    return -1;
  };
  const queue = [
    ...(fill ? empty : []).map((x) => ({ ...x, kind: "fill" })),
    ...(doSwap ? longSeated : []).map((x) => ({ ...x, kind: "swap" }))
  ];
  const gameFirst = [...queue.filter((x) => requiredGameForSeat(x.s)), ...queue.filter((x) => !requiredGameForSeat(x.s))];
  const picked = new Map();
  let skippedForGame = 0;
  for (const x of gameFirst) {
    if (used.size >= waiting.length) break;
    const i = pick(x.s);
    if (i < 0) {
      if (requiredGameForSeat(x.s)) skippedForGame += 1;
      continue;
    }
    used.add(i);
    picked.set(x, waiting[i]);
  }
  // 화면 순서는 예전처럼: 빈 Seat → 교대(오래 앉은 순 / ▶ 시작 Seat 순)
  const out = [];
  for (const x of queue) {
    const w = picked.get(x);
    if (!w) continue;
    out.push({
      seat: x.s,
      waiting: w,
      kind: x.kind,
      seatedMs: x.seatedMs,
      plan: x.plan,
      waitMs: nowMs - getWaitingDisplayStartMs(w),
      game: requiredGameForSeat(x.s)
    });
  }
  const reservedLeft = waiting.filter((w, i) => !used.has(i) && isReserved(w)).length;
  return {
    suggestions: out,
    waitingCount: waiting.length,
    longSeatedCount: longSeated.length,
    emptyCount: empty.length,
    skippedForGame,
    reservedLeft,
    rotationActive,
    rotationMode
  };
}
