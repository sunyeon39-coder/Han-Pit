/** 대기 화면 순서 — 표시 시작 시각, 오래 기다린 순 정렬, 휴대폰 화면 나누기 (waiting.js 에서 분리) */
import { toPositiveMs, getWaitingJoinMs, isWaitingBlocked } from "./waiting.js";

export function getWaitingDisplayStartMs(raw = {}) {
  const joinAnchor = getWaitingJoinMs(raw) || Date.now();
  const blockedAccumulatedMs = toPositiveMs(raw?.blockAccumulatedMs);
  if (isWaitingBlocked(raw)) {
    const checkedAt = toPositiveMs(raw?.blockCheckedAt);
    if (checkedAt > 0) return checkedAt;
  }
  if (blockedAccumulatedMs <= 0) return joinAnchor;
  const shifted = joinAnchor + blockedAccumulatedMs;
  const now = Date.now();
  return shifted > now ? joinAnchor : shifted;
}

function compareWaitingByOldestDisplayTime(a, b) {
  const da = getWaitingDisplayStartMs(a);
  const db = getWaitingDisplayStartMs(b);
  if (da !== db) return da - db;
  return String(a.id || "").localeCompare(String(b.id || ""));
}

/** 표시 타이머 기준 오래된 순(위) */
export function sortWaitingByOldestDisplayTime(list = []) {
  return [...list].sort(compareWaitingByOldestDisplayTime);
}

/** PC 패널: 비블락 먼저(각각 오래된 순), 블락은 맨 아래(오래된 순) */
export function sortWaitingForDisplay(list = []) {
  return [...list].sort((a, b) => {
    const blockedA = isWaitingBlocked(a);
    const blockedB = isWaitingBlocked(b);
    if (blockedA !== blockedB) return blockedA ? 1 : -1;
    return compareWaitingByOldestDisplayTime(a, b);
  });
}

/** 모바일: 기본 대기 / BLOCK 각각 오래된 순 */
export function partitionWaitingForMobileDisplay(list = []) {
  const normal = [];
  const blocked = [];
  for (const w of list) {
    if (isWaitingBlocked(w)) blocked.push(w);
    else normal.push(w);
  }
  return {
    normal: sortWaitingByOldestDisplayTime(normal),
    blocked: sortWaitingByOldestDisplayTime(blocked)
  };
}
