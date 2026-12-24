/** 통합 배치도 캔버스 좌석 클릭·더블클릭·끌어서 합치기 — ui-events.js 에서 분리 */
import { GL } from "./state.js";
import { showToast } from "../shared/toast.js";
import { renderSeatPlaceGrid, snapDroppedSeatPosition } from "./seat-place-grid.js";
import { openRotationSettingsModal } from "./rotation-settings.js";
import { scheduleChainGroupsRender } from "./chain-groups.js";
import { deleteSelectedSeats } from "./bulk-seat-delete.js";
import { mergeSeatIntoChain, seatLabelText } from "./rotation-chain.js";
import { layoutIsMobile } from "../layout/layout-main-route-env.js";
import {
  getSeatById,
  refreshGlobalLayoutPcOpsPanel,
  renderSeatPanel,
  renderSeats,
  renderWaiting
} from "./panel-ui.js";
import { canManageGlobalLayoutOps, canViewGlobalLayoutSeatHistory } from "./ops-access.js";
import { getCurrentTournamentWaiting, resolveSelectedWaitingForAssign } from "./waiting.js";
import { cancelPendingSeatAssignment, getPendingSeatAssignment, stagePendingSeatAssignment } from "./pending-seat-assignments.js";
import { flushOptimisticGlobalLayoutUi } from "./optimistic-seat-mutation.js";
import {
  cancelIncomingSeatSwap,
  clearSeat,
  removeManualWaiting,
  saveSeatPosition
} from "./firestore-ops.js";
import { openSeatHistoryModal } from "./seat-history-modal.js";
import { syncMyWaitingPick, syncSelectedWaitingFromMyOperatorPick } from "./waiting-picks.js";
import {
  applyGlobalLayoutCanvasTransform,
  refreshGlobalLayoutAlignButtonState,
  saveCanvasViewToStorage
} from "./canvas-viewport.js";
import { isEmptyPerson } from "./utils.js";
import {
  GLOBAL_SEAT_DOUBLE_ACTIVATE_MS,
  applyCanvasSeatSelectionClick,
  isMultiSelectPointer,
  seatWriteFailureMessage
} from "./ui-events-helpers.js";

/** 캔버스 좌석 클릭·더블클릭·끌어서 합치기 — bindGlobalLayoutEventHandlers 에서 분리 */
export function bindCanvasSeatEvents() {
  async function handleCanvasSeatActivate(seatId, e = null) {
    const sid = String(seatId || "").trim();
    if (!sid) return;
    const seat = getSeatById(sid);
    if (!seat) return;
    const now = Date.now();
    const isSameSeatQuickTap =
      GL.lastSeatTapId === sid && now - Number(GL.lastSeatTapAt || 0) < GLOBAL_SEAT_DOUBLE_ACTIVATE_MS;
    const isDoubleActivate = Number(e?.detail || 0) >= 2 || isSameSeatQuickTap;

    if (isDoubleActivate && !GL.selectedWaitingId) {
      if (getPendingSeatAssignment(sid)) {
        cancelPendingSeatAssignment(sid);
        GL.lastSeatTapAt = 0;
        GL.lastSeatTapId = "";
        renderSeats(GL.globalSeats);
        renderWaiting(getCurrentTournamentWaiting());
        return;
      }
      // 교대 확정 대기 중(10분 전)이면 취소만 — 실제 occupant는 안 건드린다.
      // 폰: 손가락 두 번 탭은 실수로 나기 쉬워 한 번 묻는다 (PC 더블클릭은 그대로)
      const askTouch = e?.pointerType === "touch" || e?.pointerType === "pen" || layoutIsMobile();
      const label = String(seat.label ?? seat.no ?? "").trim();
      if (!isEmptyPerson(String(seat.incomingPerson || "").trim())) {
        if (askTouch && !window.confirm(`SEAT ${label} 교대 예정(${String(seat.incomingPerson).trim()})을 취소할까요?`)) {
          GL.lastSeatTapAt = 0;
          GL.lastSeatTapId = "";
          return;
        }
        try {
          await cancelIncomingSeatSwap(sid);
          GL.lastSeatTapAt = 0;
          GL.lastSeatTapId = "";
        } catch (err) {
          console.error("canvas seat cancelIncomingSeatSwap error:", err);
          alert(seatWriteFailureMessage(err, "교대 취소에 실패했습니다."));
        }
        return;
      }
      if (!isEmptyPerson(String(seat.person || "").trim())) {
        if (askTouch && !window.confirm(`${String(seat.person).trim()} 님을 SEAT ${label}에서 빼서 대기로 보낼까요?`)) {
          GL.lastSeatTapAt = 0;
          GL.lastSeatTapId = "";
          return;
        }
        try {
          await clearSeat(sid);
          GL.lastSeatTapAt = 0;
          GL.lastSeatTapId = "";
        } catch (err) {
          console.error("canvas seat clearSeat error:", err);
          alert(seatWriteFailureMessage(err, "Seat 비우기에 실패했습니다."));
        }
      }
      return;
    }

    GL.lastSeatTapAt = now;
    GL.lastSeatTapId = sid;

    if (String(GL.selectedWaitingId || "").trim() && !isMultiSelectPointer(e)) {
      syncSelectedWaitingFromMyOperatorPick();
      if (!String(GL.selectedWaitingId || "").trim()) return;
      const waiting = resolveSelectedWaitingForAssign();
      if (!waiting) return;
      if (waiting.blockChecked === true) {
        alert("BLOCK 체크된 대기자는 배치할 수 없습니다.");
        return;
      }
      stagePendingSeatAssignment(sid, waiting);
      renderSeats(GL.globalSeats);
      renderWaiting(getCurrentTournamentWaiting());
      return;
    }

    applyCanvasSeatSelectionClick(sid, isMultiSelectPointer(e));
    renderSeats(GL.globalSeats);
    if (layoutIsMobile()) {
      if (GL.activeTab === "seat") renderSeatPanel();
    } else {
      refreshGlobalLayoutPcOpsPanel();
    }
    refreshGlobalLayoutAlignButtonState();
  }

  GL.app?.addEventListener("pointermove", (e) => {
    if (!GL.dragState) return;
    const st = GL.dragState;
    const dx = e.clientX - st.startX;
    const dy = e.clientY - st.startY;
    if (!st.moved) {
      const th = st.moveThreshold || 2;
      if (Math.abs(dx) <= th && Math.abs(dy) <= th) return;
      st.moved = true;
    }
    if (st.panOnly) {
      GL.canvasPanX = st.panOx + dx;
      GL.canvasPanY = st.panOy + dy;
      applyGlobalLayoutCanvasTransform(st.canvas);
      return;
    }
    const z = Math.max(0.15, GL.canvasZoom || 1);
    const inv = 1 / z;
    for (const sid of st.seatIds) {
      const b = st.boxesById.get(sid);
      const p = st.startPositions.get(sid);
      if (!b || !p) continue;
      const nextLeft = Math.max(0, p.left + dx * inv);
      const nextTop = Math.max(0, p.top + dy * inv);
      b.style.left = `${Math.round(nextLeft)}px`;
      b.style.top = `${Math.round(nextTop)}px`;
    }
    scheduleChainGroupsRender();
    updateSeatMergeHover(st, e);
  });

  // ── 아이폰 폴더처럼 합치기: Seat 하나를 끌어 다른 Seat 위에 잠깐(MERGE_HOLD_MS) 올려두면 그 Seat 가
  // 커지며 "합치기" 준비 — 그 상태로 놓으면 밀어내기 교대 체인으로 묶는다(끌던 Seat 는 제자리로).
  const MERGE_HOLD_MS = 450;
  function clearMergeHover(st) {
    if (st?.mergeTimer) clearTimeout(st.mergeTimer);
    if (st) {
      st.mergeTimer = 0;
      st.hoverTargetId = "";
      st.mergeTargetId = "";
    }
    GL.app?.querySelectorAll(".seat-box.is-merge-target").forEach((el) => el.classList.remove("is-merge-target"));
    GL.app?.querySelectorAll(".seat-box.is-merging").forEach((el) => el.classList.remove("is-merging"));
  }
  function updateSeatMergeHover(st, e) {
    if (!st.moved || st.seatIds.length !== 1 || !canManageGlobalLayoutOps()) return;
    const dragged = st.boxesById.get(st.seatIds[0]);
    let target = null;
    for (const el of document.elementsFromPoint(e.clientX, e.clientY)) {
      const box = el.closest?.(".pc-canvas .seat-box[data-seat-id]");
      if (box && box !== dragged) {
        target = box;
        break;
      }
    }
    const tid = String(target?.getAttribute("data-seat-id") || "");
    if (tid === st.hoverTargetId) return;
    clearMergeHover(st);
    if (!tid) return;
    st.hoverTargetId = tid;
    st.mergeTimer = window.setTimeout(() => {
      if (GL.dragState !== st || st.hoverTargetId !== tid) return;
      st.mergeTargetId = tid;
      target.classList.add("is-merge-target");
      dragged?.classList.add("is-merging");
      try {
        navigator.vibrate?.(15);
      } catch {
        /* noop */
      }
    }, MERGE_HOLD_MS);
  }

  GL.app?.addEventListener("pointerup", async (e) => {
    if (!GL.dragState) return;
    const current = GL.dragState;
    current.captureBox?.releasePointerCapture?.(e.pointerId);
    GL.dragState = null;
    if (!current.moved) {
      if (e.pointerType === "touch" || e.pointerType === "pen") {
        const sid = String(current.captureBox?.getAttribute("data-seat-id") || "").trim();
        if (sid) {
          GL.suppressSeatClickUntil = Date.now() + 300;
          await handleCanvasSeatActivate(sid, e);
        }
      }
      return;
    }
    GL.suppressSeatClickUntil = Date.now() + 220;
    if (current.panOnly) {
      saveCanvasViewToStorage();
      return;
    }
    const mergeTargetId = current.mergeTargetId;
    clearMergeHover(current);
    if (mergeTargetId) {
      // 합치기 — 끌던 Seat 는 원래 자리로 되돌리고(위치 저장 안 함) 체인으로 묶는다
      const draggedId = current.seatIds[0];
      const b = current.boxesById.get(draggedId);
      const p = current.startPositions.get(draggedId);
      if (b && p) {
        b.style.left = `${p.left}px`;
        b.style.top = `${p.top}px`;
      }
      scheduleChainGroupsRender();
      try {
        const r = await mergeSeatIntoChain(mergeTargetId, draggedId);
        const name = (sid) => seatLabelText((GL.globalSeats || []).find((s) => String(s.seatId) === String(sid)));
        if (r?.error === "already") showToast("이미 같은 체인입니다.", { tone: "warn" });
        else if (r?.seatIds) {
          showToast(
            `체인 ${r.letter}${r.reordered ? " 순서 변경" : ""}: ${r.seatIds.map(name).join(" → ")} → 휴식${r.enabledNow ? " (밀어내기 교대 켜짐)" : ""}`,
            { durationMs: 4000 }
          );
        }
        scheduleChainGroupsRender();
        renderSeats(GL.globalSeats);
      } catch (err) {
        console.error("mergeSeatIntoChain:", err);
        alert("체인 묶기에 실패했습니다.");
      }
      return;
    }
    // 놓은 자리에서 가장 가까운 빈 칸에 붙여 저장 — Seat 은 항상 칸에 고정된다
    const claimed = new Set();
    const targets = current.seatIds
      .map((sid) => {
        const b = current.boxesById.get(sid);
        if (!b) return null;
        const left = Number.parseFloat(b.style.left || "0") || 0;
        const top = Number.parseFloat(b.style.top || "0") || 0;
        const pos = snapDroppedSeatPosition(left, top, current.seatIds, claimed);
        b.style.left = `${pos.x}px`;
        b.style.top = `${pos.y}px`;
        return { sid, ...pos };
      })
      .filter(Boolean);
    scheduleChainGroupsRender();
    try {
      await Promise.all(targets.map((t) => saveSeatPosition(t.sid, t.x, t.y)));
      renderSeatPlaceGrid();
    } catch (err) {
      console.error("saveSeatPosition error:", err);
    }
  });

  GL.app?.addEventListener("pointercancel", (e) => {
    if (!GL.dragState) return;
    clearMergeHover(GL.dragState);
    GL.dragState.captureBox?.releasePointerCapture?.(e.pointerId);
    GL.dragState = null;
    scheduleChainGroupsRender();
  });

  GL.app?.addEventListener("click", async (e) => {
    if (e.target.closest(".gl-chain-tab, .gl-chain-head")) {
      e.preventDefault();
      e.stopPropagation();
      openRotationSettingsModal();
      return;
    }
    const historyBtn = e.target.closest(".seat-history-btn");
    if (historyBtn) {
      e.preventDefault();
      e.stopPropagation();
      if (!canViewGlobalLayoutSeatHistory()) return;
      const sid = String(historyBtn.getAttribute("data-seat-history") || "").trim();
      if (sid) {
        GL.suppressSeatClickUntil = Date.now() + 300;
        openSeatHistoryModal(sid);
      }
      return;
    }

    // 캔버스 좌석 이력은 우측 상단 버튼으로만 연다(이름/박스 클릭으로는 열지 않음).
    const box = e.target.closest(".seat-box[data-seat-id]");

    if (!canManageGlobalLayoutOps()) return;

    if (box) {
      if (Date.now() < GL.suppressSeatClickUntil) return;

      const seatId = String(box.getAttribute("data-seat-id") || "").trim();
      if (!seatId) return;
      await handleCanvasSeatActivate(seatId, e);
      return;
    }

    if (!String(GL.selectedWaitingId || "").trim()) return;
    if (!e.target.closest(".layout-canvas-viewport")) return;

    GL.selectedWaitingId = "";
    void syncMyWaitingPick("");
    flushOptimisticGlobalLayoutUi();
  });

  window.addEventListener("keydown", async (e) => {
    if (!canManageGlobalLayoutOps()) return;
    if (e.key !== "Delete" && e.key !== "Backspace") return;
    // 입력창(예: Seat 수정 모달의 라벨 입력)에서 텍스트를 지우려고 Backspace를 누른 것도
    // 이 전역 단축키에 같이 걸려서, 좌석이 선택된 상태면 타이핑 중에 조용히 삭제되는
    // 문제가 있었다 — 편집 가능한 요소에 포커스가 있으면 단축키를 무시한다.
    const target = e.target;
    const isEditableTarget =
      target?.closest?.("input, textarea, select, [contenteditable], [contenteditable='true']") != null;
    if (isEditableTarget) return;
    if (GL.selectedWaitingId && (layoutIsMobile() ? GL.activeTab === "wait" : true)) {
      try {
        await removeManualWaiting(GL.selectedWaitingId);
        flushOptimisticGlobalLayoutUi();
      } catch (err) {
        console.error("keyboard removeManualWaiting error:", err);
      }
      return;
    }
    if (!GL.selectedSeatIds.size) return;
    e.preventDefault();
    // 버튼「선택 삭제」와 같은 경로 — 한 번 묻고, 앉아 있는 사람은 대기로 돌린 뒤 삭제
    try {
      await deleteSelectedSeats();
    } catch (err) {
      console.error("keyboard deleteSelectedSeats error:", err);
    }
  });
}
