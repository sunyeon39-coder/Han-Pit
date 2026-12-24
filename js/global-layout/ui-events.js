import { GL } from "./state.js";
import { setSeatPlaceMode } from "./seat-place-grid.js";
import { bindWaitingDragDrop } from "./waiting-drag-drop.js";
import { wireDealerFinderOnce } from "./dealer-finder.js";
import { wireKeyboardShortcutsOnce } from "./keyboard-shortcuts.js";
import { layoutIsMobile } from "../layout/layout-main-route-env.js";
import {
  getSeatById,
  renderWaiting,
  setPanelOpen,
  invalidateWaitingPanelFingerprint
} from "./panel-ui.js";
import { canManageGlobalLayoutOps, canViewGlobalLayoutSeatHistory } from "./ops-access.js";
import { applyOptimisticWaitingBlockRow, applyWaitingBlockLocal, getCurrentTournamentWaiting } from "./waiting.js";
import { updateGlobalLayoutWaitingMeta } from "./meta-ui.js";
import { flushOptimisticGlobalLayoutUi } from "./optimistic-seat-mutation.js";
import {
  clearSeat,
  cancelIncomingSeatSwap,
  setWaitingBlocked,
  undoLastGlobalAction,
  redoLastGlobalAction
} from "./firestore-ops.js";
import { initGlobalSeatEditModal } from "./seat-edit-modal.js";
import { initGlobalSeatHistoryModal, wireSeatHistoryLongPress } from "./seat-history-modal.js";
import { releaseStuckGlobalLayoutMutationFlags } from "./layout-mutation-guard.js";
import { isEmptyPerson } from "./utils.js";
import { getGlobalRedoCount, getGlobalUndoCount } from "./undo-stack.js";
import { findSeatBoxEl, seatWriteFailureMessage } from "./ui-events-helpers.js";
import { bindPanelActionEvents } from "./ui-events-panel.js";
import { bindLayoutModeViewportSync, bindMobileDockEvents, bindTopbarAutoHideEvents } from "./ui-events-mobile.js";
import { bindCanvasSeatEvents } from "./ui-events-canvas.js";

/** 관리자 로그인 후 하단 시트 버튼 표시 */
export function syncGlobalLayoutMobileChrome() {
  const show = canManageGlobalLayoutOps();
  if (GL.mobileAddSeatBtn) GL.mobileAddSeatBtn.style.display = show ? "" : "none";
  if (GL.mobileAddWaitingBtn) GL.mobileAddWaitingBtn.style.display = show ? "" : "none";
}

export function bindGlobalLayoutEventHandlers() {
  if (GL._globalLayoutEventsBound) return;
  GL._globalLayoutEventsBound = true;

  wireDealerFinderOnce();
  wireKeyboardShortcutsOnce();
  initGlobalSeatEditModal();
  initGlobalSeatHistoryModal();
  bindWaitingDragDrop();

  // 대기자 검색 — 입력칸은 목록 갱신 때 다시 그려지지 않으므로(포커스 유지) 값만 GL 에 두고 다시 그린다
  GL.panelContent?.addEventListener("input", (e) => {
    const input = e.target instanceof Element ? e.target.closest("#waitSearchInput") : null;
    if (!input) return;
    GL.waitSearchQuery = String(input.value || "");
    renderWaiting(getCurrentTournamentWaiting());
  });
  GL.panelContent?.addEventListener("keydown", (e) => {
    const input = e.target instanceof Element ? e.target.closest("#waitSearchInput") : null;
    if (!input || e.key !== "Escape") return;
    e.stopPropagation();
    input.value = "";
    GL.waitSearchQuery = "";
    renderWaiting(getCurrentTournamentWaiting());
  });

  // 캔버스 좌석은 길게 누르기 대신 우측 상단 버튼으로 이력을 연다(드래그 이동과 충돌 방지).
  if (GL.panelContent) {
    wireSeatHistoryLongPress(GL.panelContent, {
      canOpen: () => canViewGlobalLayoutSeatHistory()
    });
  }

  GL.backBtn?.addEventListener("click", () => {
    location.href = `./index.html?tournamentId=${encodeURIComponent(GL.tournamentId)}`;
  });

  document.getElementById("metaStats")?.addEventListener("click", async (e) => {
    if (!canManageGlobalLayoutOps()) return;
    if (layoutIsMobile() && GL.activeTab !== "seat") return;
    if (e.target.closest("#globalUndoToolbarBtn")) {
      e.preventDefault();
      e.stopPropagation();
      const btn = e.target.closest("#globalUndoToolbarBtn");
      if (getGlobalUndoCount() <= 0 || btn?.disabled) return;
      await undoLastGlobalAction();
      return;
    }
    if (e.target.closest("#globalRedoToolbarBtn")) {
      e.preventDefault();
      e.stopPropagation();
      const btn = e.target.closest("#globalRedoToolbarBtn");
      if (getGlobalRedoCount() <= 0 || btn?.disabled) return;
      await redoLastGlobalAction();
    }
  });

  bindPanelActionEvents();

  GL.panelContent?.addEventListener("change", async (e) => {
    const blockCb = e.target.closest("[data-block-wid]");
    if (!blockCb) return;
    e.stopPropagation();
    if (!canManageGlobalLayoutOps()) {
      blockCb.checked = !blockCb.checked;
      alert("운영 권한이 필요합니다.");
      return;
    }
    const wid = String(blockCb.getAttribute("data-block-wid") || "").trim();
    if (!wid) return;
    const nextChecked = !!blockCb.checked;
    applyWaitingBlockLocal(wid, nextChecked);
    applyOptimisticWaitingBlockRow(blockCb.closest("[data-wid]"), nextChecked);
    invalidateWaitingPanelFingerprint();
    updateGlobalLayoutWaitingMeta();
    blockCb.disabled = true;
    try {
      await setWaitingBlocked(wid, nextChecked);
    } catch (err) {
      console.error("setWaitingBlocked error:", err);
      flushOptimisticGlobalLayoutUi();
    } finally {
      blockCb.disabled = false;
    }
  });

  GL.panelContent?.addEventListener("dblclick", async (e) => {
    if (!canManageGlobalLayoutOps()) return;
    const row = e.target.closest("[data-select-seat]");
    if (!row) return;
    const seatId = String(row.getAttribute("data-select-seat") || "").trim();
    if (!seatId) return;
    const seat = getSeatById(seatId);
    if (!seat) return;
    // 교대 확정 대기 중(10분 전)이면 취소만 — 실제 occupant는 안 건드린다.
    if (!isEmptyPerson(String(seat.incomingPerson || "").trim())) {
      try {
        await cancelIncomingSeatSwap(seatId);
      } catch (err) {
        console.error("panel dblclick cancelIncomingSeatSwap error:", err);
        alert(seatWriteFailureMessage(err, "교대 취소에 실패했습니다."));
      }
      return;
    }
    if (isEmptyPerson(String(seat.person || "").trim())) return;
    try {
      await clearSeat(seatId);
    } catch (err) {
      console.error("panel dblclick clearSeat error:", err);
      alert(seatWriteFailureMessage(err, "Seat 비우기에 실패했습니다."));
    }
  });

  bindMobileDockEvents();

  bindTopbarAutoHideEvents();

  GL.menuBtn?.addEventListener("click", () => {
    if (layoutIsMobile()) {
      setPanelOpen(false);
      GL.mobileSheet?.classList.toggle("open");
      return;
    }
    GL.mobileSheet?.classList.remove("open");
    setPanelOpen(!GL.panelOpen);
  });

  GL.mobileAddSeatBtn?.addEventListener("click", () => {
    if (!canManageGlobalLayoutOps()) return;
    // PC: Seat 추가 줄은 없어졌다 — 캔버스 칸을 눌러 만드는 배치 모드로
    setSeatPlaceMode(true);
  });

  GL.mobileAddWaitingBtn?.addEventListener("click", () => {
    if (!canManageGlobalLayoutOps()) return;
    GL.activeTab = "wait";
    setPanelOpen(true);
    renderWaiting(getCurrentTournamentWaiting());
    requestAnimationFrame(() => document.getElementById("manualWaitingNameInput")?.focus());
  });

  bindLayoutModeViewportSync();

  window.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (!GL.panelOpen) return;
    const modal = document.getElementById("globalSeatEditModal");
    if (modal?.classList.contains("global-seat-edit-modal--open")) return;
    const tag = (document.activeElement && document.activeElement.tagName) || "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    setPanelOpen(false);
  });

  GL.app?.addEventListener("pointerdown", (e) => {
    releaseStuckGlobalLayoutMutationFlags();
    if (!canManageGlobalLayoutOps()) return;
    if (e.target.closest(".seat-history-btn")) return;
    const box = e.target.closest(".seat-box[data-seat-id]");
    if (!box) return;
    const seatId = String(box.getAttribute("data-seat-id") || "").trim();
    if (!seatId) return;
    const canvas = GL.app.querySelector(".pc-canvas");
    if (!canvas) return;

    const inner = canvas.querySelector(".canvas-inner") || canvas;
    const groupIds =
      GL.selectedSeatIds.has(seatId) && GL.selectedSeatIds.size > 1
        ? [...GL.selectedSeatIds]
        : [seatId];

    const boxesById = new Map();
    const startPositions = new Map();
    for (const sid of groupIds) {
      const b = sid === seatId ? box : findSeatBoxEl(inner, sid);
      if (!b) continue;
      boxesById.set(sid, b);
      startPositions.set(sid, {
        left: Number.parseFloat(b.style.left || "0") || 0,
        top: Number.parseFloat(b.style.top || "0") || 0
      });
    }
    if (!boxesById.size) return;

    GL.dragState = {
      captureBox: box,
      seatIds: [...boxesById.keys()],
      boxesById,
      canvas,
      startX: e.clientX,
      startY: e.clientY,
      startPositions,
      // 손가락 탭은 2px 이상 흔들리기 쉬워 "이동"으로 잡히고 배치 탭이 무시됐다
      moveThreshold: e.pointerType === "mouse" ? 2 : 8,
      moved: false,
      // 폰·태블릿 손가락: 좌석 위에서 밀어도 화면만 움직인다(좌석 이동·체인 합치기 X).
      // 화면을 옮기려다 좌석이 엉뚱한 칸으로 옮겨지거나 체인으로 묶이던 문제.
      panOnly: e.pointerType !== "mouse" && !GL.seatPlaceMode,
      panOx: GL.canvasPanX,
      panOy: GL.canvasPanY
    };
    box.setPointerCapture?.(e.pointerId);
  });

  bindCanvasSeatEvents();

  syncGlobalLayoutMobileChrome();
}

