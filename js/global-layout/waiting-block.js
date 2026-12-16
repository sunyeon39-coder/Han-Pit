/** 대기 BLOCK — 내가 방금 누른 BLOCK 을 서버 반영 전까지 지키기(pending), 서버 대기 목록 합치기, 대기 행에 BLOCK 적용 (waiting.js 에서 분리) */
import { waitingRowMatchesPerson } from "./fs-waiting-merge.js";
import { GL } from "./state.js";
import {
  dedupeGlobalWaitingRows,
  waitingPersonIdentityKey,
  personIdentityMatches
} from "../shared/tournament-waiting-queue.js";
import { fmtElapsed, makeUid, timerClass } from "./utils.js";
import { materializeWaitingInGlobal, isPersonSeatedInGlobalSeats } from "./waiting.js";

/** 내가 방금 누른 BLOCK 을 늦게 온 스냅샷이 덮지 않게 지키는 시간 — 저장은 보통 1~2초 */
const PENDING_BLOCK_TTL_MS = 30 * 1000;

export function setPendingWaitingBlock(target = {}, nextChecked = false, now = Date.now()) {
  const key = waitingPersonIdentityKey(target);
  if (!key) return;
  if (!GL.pendingWaitingBlockByPerson) GL.pendingWaitingBlockByPerson = new Map();

  const person = {
    uid: String(target.uid || "").trim(),
    email: String(target.email || "").trim(),
    name: String(target.name || target.nickname || "").trim()
  };

  if (nextChecked === true) {
    GL.pendingWaitingBlockByPerson.set(key, {
      at: Date.now(),
      target: person,
      blockChecked: true,
      blockCheckedAt: now,
      blockAccumulatedMs: Number(target.blockAccumulatedMs || 0) || 0
    });
    return;
  }

  const startedAt = Number(target.blockCheckedAt || 0);
  const elapsed = startedAt > 0 ? Math.max(0, now - startedAt) : 0;
  GL.pendingWaitingBlockByPerson.set(key, {
    at: Date.now(),
    target: person,
    blockChecked: false,
    blockCheckedAt: null,
    blockAccumulatedMs: Number(target.blockAccumulatedMs || 0) + elapsed
  });
}

function findPendingBlockForPerson(row = {}) {
  if (!GL.pendingWaitingBlockByPerson?.size) return null;
  const now = Date.now();
  for (const [key, pending] of GL.pendingWaitingBlockByPerson.entries()) {
    // 오래된 임시 상태는 버린다 — 서버와 끝내 안 맞으면 이 화면만 다르게 보이게 된다
    if (now - Number(pending?.at || 0) > PENDING_BLOCK_TTL_MS) {
      GL.pendingWaitingBlockByPerson.delete(key);
      continue;
    }
    if (pending?.target && personIdentityMatches(row, pending.target)) return pending;
  }
  return null;
}

function deletePendingBlockForPerson(row = {}) {
  if (!GL.pendingWaitingBlockByPerson?.size) return;
  for (const [key, pending] of GL.pendingWaitingBlockByPerson.entries()) {
    if (pending?.target && personIdentityMatches(row, pending.target)) {
      GL.pendingWaitingBlockByPerson.delete(key);
      return;
    }
  }
}

function reconcilePendingWaitingBlocks(rows = []) {
  if (!GL.pendingWaitingBlockByPerson?.size) return rows;
  for (const row of rows) {
    const pending = findPendingBlockForPerson(row);
    if (!pending) continue;
    const rowBlocked = row.blockChecked === true;
    const wantBlocked = pending.blockChecked === true;
    if (rowBlocked === wantBlocked) deletePendingBlockForPerson(row);
  }
  return rows;
}

function applyPendingBlockPatch(row = {}, pending = null) {
  if (!pending) return row;
  const rowBlocked = row.blockChecked === true;
  const wantBlocked = pending.blockChecked === true;
  if (rowBlocked === wantBlocked) return row;
  if (wantBlocked) {
    return {
      ...row,
      blockChecked: true,
      blockCheckedAt: pending.blockCheckedAt ?? Date.now(),
      blockAccumulatedMs: Number(pending.blockAccumulatedMs || 0) || 0
    };
  }
  return {
    ...row,
    blockChecked: false,
    blockCheckedAt: null,
    blockAccumulatedMs: Number(pending.blockAccumulatedMs ?? row.blockAccumulatedMs ?? 0) || 0
  };
}

/** Firestore·heal·캐시 스냅샷 수신 시 BLOCK 상태를 안정적으로 병합 */
export function mergeIncomingGlobalWaiting(incoming = [], local = []) {
  const tid = String(GL.tournamentId || "").trim();
  let rows = dedupeGlobalWaitingRows(Array.isArray(incoming) ? [...incoming] : [], tid);

  rows = rows.map((remote) => {
    let row = { ...remote };
    // 예전엔 "내 화면에서 BLOCK 이면 서버가 해제돼도 BLOCK 유지" 규칙이 있어서, 다른 관리자가 푼 BLOCK 이
    // 이 화면에선 새로고침 전까지 안 풀렸다(2026-12-12). 내가 방금 바꾼 것만 아래 pending 으로 지킨다.
    const pending = findPendingBlockForPerson(row);
    if (pending) {
      row = applyPendingBlockPatch(row, pending);
    }
    return row;
  });

  if (GL.pendingWaitingBlockByPerson?.size) {
    for (const [, pending] of GL.pendingWaitingBlockByPerson.entries()) {
      const hasMatch = rows.some((row) => personIdentityMatches(row, pending?.target || {}));
      if (hasMatch) continue;
      const localRow = (local || []).find((row) => personIdentityMatches(row, pending?.target || {}));
      // 서버에서 대기 문서가 지워진 이유가 "좌석에 배치됨"이면 BLOCK 잠금 때문에 되살리지 않는다
      if (localRow && !isPersonSeatedInGlobalSeats(GL.globalSeats, localRow)) {
        rows.push(applyPendingBlockPatch({ ...localRow }, pending));
      }
    }
  }

  rows = dedupeGlobalWaitingRows(rows, tid);
  return reconcilePendingWaitingBlocks(rows);
}

/** @deprecated mergeIncomingGlobalWaiting 사용 */
export function mergeRemoteGlobalWaitingPreservingLocalBlock(incoming = [], local = []) {
  return mergeIncomingGlobalWaiting(incoming, local);
}

function waitingRowMatchesBlockTarget(row = {}, waitingId = "", target = {}, tournamentId = "") {
  const wid = String(waitingId || "").trim();
  const tid = String(tournamentId || GL.tournamentId || "").trim();
  const targetTid = String(target?.tournamentId || tid).trim();
  const wTid = String(row?.tournamentId || "").trim();
  if (targetTid && wTid && targetTid !== wTid) return false;
  const wId = String(row?.id || "").trim();
  if (wid && wId === wid) return true;
  return waitingRowMatchesPerson(row, tid, target);
}

export function applyBlockFieldsToWaitingRow(row = {}, nextChecked = false, now = Date.now()) {
  const base = { ...row };
  if (nextChecked) {
    base.blockChecked = true;
    base.blockCheckedAt = now;
    return base;
  }
  const startedAt = Number(base.blockCheckedAt || 0);
  const elapsed = startedAt > 0 ? Math.max(0, now - startedAt) : 0;
  base.blockChecked = false;
  base.blockCheckedAt = null;
  base.blockAccumulatedMs = Number(base.blockAccumulatedMs || 0) + elapsed;
  return base;
}

export function applyWaitingBlockToWaitingArray(arr = [], waitingId = "", target = {}, nextChecked = false, now = Date.now()) {
  const list = Array.isArray(arr) ? [...arr] : [];
  const tid = String(GL.tournamentId || "").trim();
  let changed = false;
  let matched = false;
  const next = list.map((row) => {
    if (!row || typeof row !== "object") return row;
    if (!waitingRowMatchesBlockTarget(row, waitingId, target, tid)) return row;
    matched = true;
    const prevChecked = row.blockChecked === true;
    if (prevChecked === nextChecked) return row;
    changed = true;
    return applyBlockFieldsToWaitingRow(row, nextChecked, now);
  });

  if (!matched && nextChecked) {
    changed = true;
    next.push(
      applyBlockFieldsToWaitingRow(
        {
          id: String(waitingId || "").trim() || makeUid("wait"),
          uid: String(target.uid || "").trim(),
          email: String(target.email || "").trim(),
          name: String(target.name || "").trim(),
          tournamentId: tid,
          joinedAt: Number(target.joinedAt || target.createdAt || now) || now
        },
        true,
        now
      )
    );
  }

  return { next, changed };
}

export function applyWaitingBlockLocal(waitingId = "", checked = false) {
  const wid = String(waitingId || "").trim();
  if (!wid || !Array.isArray(GL.globalWaiting)) return;

  const now = Date.now();
  const nextChecked = checked === true;
  GL.dataRevision = (GL.dataRevision || 0) + 1;

  const seed =
    materializeWaitingInGlobal(wid) ||
    GL.globalWaiting.find((w) => String(w?.id || "").trim() === wid) ||
    null;

  const blockTarget = seed || { id: wid };

  GL.globalWaiting = dedupeGlobalWaitingRows(
    GL.globalWaiting.map((w) => {
      if (!waitingRowMatchesBlockTarget(w, wid, blockTarget, GL.tournamentId)) return w;
      return applyBlockFieldsToWaitingRow(w, nextChecked, now);
    }),
    GL.tournamentId
  );
  const matched =
    GL.globalWaiting.find((w) =>
      waitingRowMatchesBlockTarget(w, wid, blockTarget, GL.tournamentId)
    ) || blockTarget;
  setPendingWaitingBlock(matched, nextChecked, now);
  GL._waitingListCache = null;
  GL._waitingListCacheRev = -1;
}

/** 목록 행 DOM — BLOCK 체크 직후 타이머·뱃지 즉시 반영 */
export function applyOptimisticWaitingBlockRow(row, checked) {
  if (!row) return;
  const now = Date.now();
  const nextChecked = checked === true;

  const joinMs = Number(row.getAttribute("data-wait-join-ms") || "0") || now;
  const prevAccumMs = Number(row.getAttribute("data-block-accum-ms") || "0") || 0;
  const prevCheckedAtMs = Number(row.getAttribute("data-block-checked-at-ms") || "0") || 0;
  const chip = row.querySelector(".time-chip[data-wait-start]");

  row.classList.toggle("is-blocked", nextChecked);

  const nameEl = row.querySelector(".seat-manage-name, .mobile-wait-name");
  let badge = row.querySelector(".wait-block-badge");
  if (nextChecked) {
    if (!badge && nameEl?.parentElement) {
      badge = document.createElement("span");
      badge.className = "wait-block-badge";
      badge.textContent = "BLOCK";
      nameEl.insertAdjacentElement("afterend", badge);
    }
  } else if (badge) {
    badge.remove();
  }

  let startMs = now;
  if (nextChecked) {
    row.setAttribute("data-block-checked-at-ms", String(now));
    startMs = now;
  } else {
    const effectiveCheckedAt = prevCheckedAtMs > 0 ? prevCheckedAtMs : now;
    const blockedElapsed = Math.max(0, now - effectiveCheckedAt);
    const nextAccumMs = prevAccumMs + blockedElapsed;
    row.setAttribute("data-block-accum-ms", String(nextAccumMs));
    row.setAttribute("data-block-checked-at-ms", "0");
    startMs = Math.min(now, joinMs + nextAccumMs);
  }

  if (!chip) return;
  chip.setAttribute("data-wait-start", String(startMs));
  const elapsed = Math.max(0, now - startMs);
  chip.textContent = fmtElapsed(elapsed);
  const cls = timerClass(elapsed);
  chip.classList.remove("t-green", "t-yellow", "t-orange", "t-red");
  chip.classList.add(cls);
}
