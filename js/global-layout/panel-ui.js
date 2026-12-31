import { auth } from "../firebase.js";
import { isSeatAssignedToCurrentUser } from "../layout/layout-main-identity.js";
import { layoutIsMobile } from "../layout/layout-main-route-env.js";
import { GL } from "./state.js";
import { updateGlobalLayoutMetaCounts } from "./meta-ui.js";
import {
  escapeHtml,
  isEmptyPerson,
  toMillis,
  timerClass,
  getSeatPosition,
  getSeatById,
  resolveSeatSwapDisplay
} from "./utils.js";
import { getCurrentTournamentWaiting } from "./waiting.js";
import { renderChainGroups } from "./chain-groups.js";
import { renderGameView } from "./game-view.js";
import { seatGameBadgeHtml, seatGameState, updateGameMismatchAlert } from "./dealer-games.js";
import { renderSeatPlaceGrid } from "./seat-place-grid.js";
import {
  applyGlobalLayoutCanvasTransform,
  wireGlobalLayoutCanvasViewport,
  refreshGlobalLayoutAlignButtonState
} from "./canvas-viewport.js";
import { buildEventBoxPaletteMap, getEventBoxPaletteClass } from "./event-box-palette.js";
import { isUnassignedSeat } from "./unassigned-seat.js";
import { syncSeatBoxesInContainer } from "../shared/sync-seat-box-dom.js";
import { canManageGlobalLayoutOps, canViewGlobalLayoutSeatHistory } from "./ops-access.js";
import { seatAlertClass } from "../shared/seat-alert.js";
import { getRemoteStagedForSeat, remoteStagedLabel, isRemoteStagedOwnOnly } from "./remote-staged-seats.js";
import { renderWaiting } from "./panel-waiting.js";
import { applySeatCheckBadge } from "./seat-check.js";
import { chainPreviewHtml, renderSeatPanel } from "./panel-seat-list.js";
export { getDefaultEventBoxForNewSeat, renderSeatPanel, updateSeatPanelTimers } from "./panel-seat-list.js";
export { normalizeWaitSearch, renderWaiting, updateWaitingTimersInPanel } from "./panel-waiting.js";
export { capturePanelScroll, restorePanelScroll } from "./panel-scroll.js";

function buildGlobalSeatsByIdMap() {
  const map = new Map();
  for (const seat of GL.globalSeats || []) {
    const sid = String(seat?.seatId || "").trim();
    if (sid) map.set(sid, seat);
  }
  return map;
}

export function invalidateWaitingPanelFingerprint() {
  GL._waitingPanelFp = null;
}

function buildGlobalSeatBoxState(s, idx, paletteMap) {
  const seatId = String(s.seatId || "").trim();
  const pending = GL.pendingSeatAssignments.get(seatId) || null;
  const isAdminView = canManageGlobalLayoutOps();
  // 다른 관리자가 "배치확인" 전에 이 seat 에 넣어둔 사람 (내 임시 배치가 있으면 내 것이 우선).
  // 실제 좌석은 아직 안 바뀌었으므로 앉아 있는 사람·교대 표시는 그대로 두고 라벨만 붙인다.
  const remoteStaged = pending ? [] : getRemoteStagedForSeat(seatId, isAdminView);
  const remote = remoteStaged[0] || null;
  const occupied = !isEmptyPerson(String(s.person || "").trim());
  const swapDisplay = occupied && !pending
    ? resolveSeatSwapDisplay(s, Date.now(), { isAdminView })
    : null;
  const name = pending
    ? String(pending.waiting?.name || "").trim() || "-"
    : swapDisplay
      ? swapDisplay.name || "-"
      : remote && !occupied
        ? remote.name || "-"
        : "-";
  const remoteLabel = remote ? remoteStagedLabel(remoteStaged, { withName: occupied }) : "";
  const isSelf = occupied && isSeatAssignedToCurrentUser(s, auth.currentUser, GL.userProfile);
  const personClass = [occupied || pending || remote ? "seat-person" : "seat-person is-empty", isSelf ? "is-self" : ""]
    .filter(Boolean)
    .join(" ");
  const selectedClass = GL.selectedSeatIds.has(seatId) ? "selected" : "";
  const x = Number.isFinite(Number(s.x)) ? Number(s.x) : getSeatPosition(idx).x;
  const y = Number.isFinite(Number(s.y)) ? Number(s.y) : getSeatPosition(idx).y;
  // 색 기준 시각은 오른쪽 Seat 목록과 같이 "지금 보여주는 사람" 기준(swapDisplay.timeBasisMs) —
  // 교대 확정 시점엔 서버가 seatedAt 을 바꾸기 전(최대 ~1분)까지 이전 딜러 착석 시간으로
  // 칠해져 목록(초록)과 캔버스(주황)가 어긋났다.
  const seatedAtMs = occupied ? swapDisplay?.timeBasisMs || toMillis(s.seatedAt || 0) : 0;
  const elapsedMs = occupied ? (seatedAtMs > 0 ? Date.now() - seatedAtMs : 0) : 0;
  const timerCls = occupied ? timerClass(elapsedMs) : "";
  const isBlinkOn = swapDisplay?.highlight === true;
  const paletteClass = getEventBoxPaletteClass(s, paletteMap);
  const alertClass = seatAlertClass(s, isAdminView);
  const gameState = seatGameState(s);
  const seatBoxClass = [
    "seat-box",
    paletteClass,
    occupied ? "is-occupied" : "",
    timerCls,
    selectedClass,
    alertClass,
    pending ? "is-pending-assign" : "",
    remote ? "is-remote-pending-assign" : "",
    remote && isRemoteStagedOwnOnly(remoteStaged) ? "is-remote-own" : "",
    isBlinkOn ? "is-confirm-blink" : "",
    gameState ? "has-game" : "",
    gameState?.mismatch ? "is-game-mismatch" : ""
  ]
    .filter(Boolean)
    .join(" ");
  const canvasLabel = String(s.label ?? s.no ?? "").trim() || "—";
  const showHistoryBtn = canViewGlobalLayoutSeatHistory();
  const historyBtnHtml = showHistoryBtn
    ? `<button type="button" class="seat-history-btn" data-seat-history="${escapeHtml(seatId)}" aria-label="배치 이력 보기" title="배치 이력">
          <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" focusable="false">
            <path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z"/>
          </svg>
        </button>`
    : "";
  return {
    seatId,
    idAttr: "data-seat-id",
    className: seatBoxClass,
    x,
    y,
    innerHtml: `
        ${historyBtnHtml}
        <span class="seat-check-badge" hidden></span>
        ${seatGameBadgeHtml(gameState)}
        <div class="seat-title" aria-label="SEAT ${escapeHtml(canvasLabel)}">${escapeHtml(canvasLabel)}</div>
        <div class="${personClass}">${escapeHtml(isUnassignedSeat(s) && !occupied && !pending ? "이벤트 미지정" : name)}</div>
        ${remote ? `<div class="seat-remote-stage" style="--op-color:${escapeHtml(remote.color)}">${escapeHtml(remoteLabel)}</div>` : ""}
        ${remote ? "" : chainPreviewHtml(seatId)}
      `
  };
}

function syncGlobalLayoutPcCanvas(seats) {
  const inner = GL.app?.querySelector(".canvas-inner");
  if (!inner) return false;
  const paletteMap = buildEventBoxPaletteMap(seats);
  const result = syncSeatBoxesInContainer(inner, seats, {
    getSeatId: (box) => box.getAttribute("data-seat-id"),
    buildBoxState: (s, idx) => buildGlobalSeatBoxState(s, idx, paletteMap)
  });
  if (result.rebuilt) return false;
  updateCanvasSeatTimerClasses();
  refreshGlobalLayoutAlignButtonState();
  return true;
}

export function updateCanvasSeatTimerClasses() {
  if (!GL.app) return;
  const root = GL.app.querySelector(".pc-canvas");
  if (!root) return;
  const now = Date.now();
  const isAdminView = canManageGlobalLayoutOps();
  const seatById = buildGlobalSeatsByIdMap();
  root.querySelectorAll(".seat-box[data-seat-id]").forEach((box) => {
    const id = String(box.getAttribute("data-seat-id") || "").trim();
    const s = seatById.get(id);
    applySeatCheckBadge(box, s, now);
    if (!s || isEmptyPerson(String(s.person || "").trim())) {
      box.classList.remove("t-green", "t-yellow", "t-orange", "t-red");
      return;
    }
    const swapDisplay = GL.pendingSeatAssignments.get(id)
      ? null
      : resolveSeatSwapDisplay(s, now, { isAdminView });
    // 오른쪽 Seat 목록 타이머와 같은 기준 — 교대 확정 순간 목록과 동시에 색이 바뀌게
    const seatedAtMs = swapDisplay?.timeBasisMs || toMillis(s.seatedAt || 0);
    const elapsed = seatedAtMs > 0 ? now - seatedAtMs : 0;
    const cls = timerClass(elapsed);
    if (!box.classList.contains(cls)) {
      box.classList.remove("t-green", "t-yellow", "t-orange", "t-red");
      box.classList.add(cls);
    }
    if (swapDisplay) {
      box.classList.toggle("is-confirm-blink", swapDisplay.highlight);
      const personEl = box.querySelector(".seat-person");
      if (personEl) personEl.textContent = swapDisplay.name || "-";
    }
  });
}

export function setPanelOpen(nextOpen) {
  GL.panelOpen = !!nextOpen;
  GL.pcPanel?.classList.toggle("open", GL.panelOpen);
  GL.app?.classList.toggle("with-panel", GL.panelOpen);
}

/** PC 우측 패널: 대기·Seat 동시 갱신 */
export function refreshGlobalLayoutPcOpsPanel() {
  if (layoutIsMobile()) return;
  renderWaiting(getCurrentTournamentWaiting());
  renderSeatPanel();
}

export function isTypingInPanel() {
  const el = document.activeElement;
  if (!el) return false;
  if (!(el instanceof HTMLElement)) return false;
  const modal = document.getElementById("globalSeatEditModal");
  if (modal?.classList.contains("global-seat-edit-modal--open") && modal.contains(el)) {
    return true;
  }
  const seatAddList = document.getElementById("seatAddEventList");
  if (seatAddList && !seatAddList.hidden) return true;
  if (document.getElementById("seatAddEventPick")?.contains(el)) return true;
  if (!GL.panelContent?.contains(el)) return false;
  const tag = String(el.tagName || "").toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  if (el.isContentEditable) return true;
  return false;
}

export { getSeatById };

function canvasViewportHint() {
  return canManageGlobalLayoutOps()
    ? "빈 영역을 드래그하면 화면을 이동합니다. 상단 버튼으로 확대·축소. Seat 위에서 옮기려면 Shift를 누른 채 드래그하세요."
    : "";
}

export function renderSeats(seats = []) {
  if (!GL.app) return;
  // 그리기가 끝난 직후(같은 틱) 체인 묶음 테두리도 Seat 위치에 맞춰 다시 그린다
  queueMicrotask(renderChainGroups);
  // Seat 배치 칸도 Seat 위치가 바뀔 때마다 다시 계산(켜져 있을 때만 그려짐)
  queueMicrotask(renderSeatPlaceGrid);
  // Seat 칸 머리의 "게임 불일치 N석"
  queueMicrotask(updateGameMismatchAlert);
  // 게임별 보기 칩 · 집중 표시
  queueMicrotask(renderGameView);
  updateGlobalLayoutMetaCounts(seats);
  // 휴대폰(접힌 화면)은 항상 TV 화면 — 그 아래에는 아무것도 그리지 않는다
  if (layoutIsMobile()) {
    GL.app.innerHTML = "";
    return;
  }
  if (!seats.length) {
    GL.app.innerHTML = `
      <div class="layout-canvas-viewport" title="${escapeHtml(canvasViewportHint())}">
        <div class="canvas pc-canvas">
          <div class="canvas-inner">
            ${GL.globalSeatsSnapshotSeen ? `<div class="empty-panel" style="position:absolute;left:24px;top:24px;width:260px;">
              아직 생성된 전역 좌석이 없습니다.
            </div>` : ""}
          </div>
        </div>
      </div>
    `;
    GL.seatCountEl.textContent = "SEAT: 0";
    if (GL.assignedCountEl) GL.assignedCountEl.textContent = "ASSIGNED: 0";
    const vp = GL.app.querySelector(".layout-canvas-viewport");
    const cv = GL.app.querySelector(".pc-canvas");
    if (vp && cv) {
      wireGlobalLayoutCanvasViewport(vp, cv);
      applyGlobalLayoutCanvasTransform(cv);
    }
    refreshGlobalLayoutAlignButtonState();
    return;
  }

  if (syncGlobalLayoutPcCanvas(seats)) {
    const vp = GL.app.querySelector(".layout-canvas-viewport");
    const cv = GL.app.querySelector(".pc-canvas");
    if (vp && cv) applyGlobalLayoutCanvasTransform(cv);
    return;
  }

  const sorted = [...seats].sort((a, b) => (a.order || 0) - (b.order || 0));
  const paletteMap = buildEventBoxPaletteMap(sorted);
  const seatHtml = sorted.map((s, idx) => {
    const st = buildGlobalSeatBoxState(s, idx, paletteMap);
    return `
      <div class="${st.className}" data-seat-id="${escapeHtml(st.seatId)}" style="left:${st.x}px;top:${st.y}px;">
        ${st.innerHtml}
      </div>
    `;
  }).join("");

  GL.app.innerHTML = `
    <div class="layout-canvas-viewport" title="${escapeHtml(canvasViewportHint())}">
      <div class="canvas pc-canvas">
        <div class="canvas-inner">
          ${seatHtml}
        </div>
      </div>
    </div>
  `;
  updateCanvasSeatTimerClasses();
  const vp = GL.app.querySelector(".layout-canvas-viewport");
  const cv = GL.app.querySelector(".pc-canvas");
  if (vp && cv) {
    wireGlobalLayoutCanvasViewport(vp, cv);
    applyGlobalLayoutCanvasTransform(cv);
  }
  refreshGlobalLayoutAlignButtonState();
}

