import { GL } from "./state.js";
import { showToast } from "../shared/toast.js";
import { setSeatPlaceMode, snapDroppedSeatPosition, renderSeatPlaceGrid } from "./seat-place-grid.js";
import { bindWaitingDragDrop } from "./waiting-drag-drop.js";
import { openRotationSuggestModal, openWorkSummaryModal } from "./ops-insights.js";
import { openTvMode } from "./tv-mode.js";
import { openRotationSettingsModal } from "./rotation-settings.js";
import { scheduleChainGroupsRender } from "./chain-groups.js";
import { openDealerGamesModal } from "./dealer-games.js";
import { wireDealerFinderOnce } from "./dealer-finder.js";
import { wireKeyboardShortcutsOnce } from "./keyboard-shortcuts.js";
import { deleteSelectedSeats } from "./bulk-seat-delete.js";
import { mergeSeatIntoChain, seatLabelText } from "./rotation-chain.js";
import { clearOwnOtherSessionStaged } from "./remote-staged-seats.js";
import { reclaimMyPickFromOtherWindow } from "./waiting-picks.js";
import { sendDealerCall } from "../shared/dealer-call.js";
import { getOperatorDisplayName } from "./waiting-picks.js";
import { layoutIsMobile } from "../layout/layout-main-route-env.js";
import {
  getSeatById,
  renderSeats,
  renderSeatPanel,
  renderWaiting,
  refreshGlobalLayoutPcOpsPanel,
  setPanelOpen,
  invalidateWaitingPanelFingerprint
} from "./panel-ui.js";
import { canManageGlobalLayoutOps, canViewGlobalLayoutSeatHistory } from "./ops-access.js";
import {
  applyOptimisticWaitingBlockRow,
  applyWaitingBlockLocal,
  getCurrentTournamentWaiting,
  getCurrentTournamentPreShift,
  resolveSelectedWaitingForAssign
} from "./waiting.js";
import { setPreShift } from "./pre-shift.js";
import {
  stagePendingSeatAssignment,
  cancelPendingSeatAssignment,
  getPendingSeatAssignment,
  confirmAllPendingSeatAssignments,
  hasPendingSeatAssignments
} from "./pending-seat-assignments.js";
import { updateGlobalLayoutWaitingMeta } from "./meta-ui.js";
import { flushOptimisticGlobalLayoutUi } from "./optimistic-seat-mutation.js";
import {
  saveSeatPosition,
  clearSeat,
  cancelIncomingSeatSwap,
  deleteGlobalSeat,
  addGlobalSeat,
  addManualWaiting,
  addManualWaitingByName,
  removeManualWaiting,
  setWaitingBlocked,
  undoLastGlobalAction,
  redoLastGlobalAction
} from "./firestore-ops.js";
import { initGlobalSeatEditModal, openSeatEditModal } from "./seat-edit-modal.js";
import {
  initGlobalSeatHistoryModal,
  openSeatHistoryModal,
  tryOpenSeatHistoryFromPersonClick,
  wireSeatHistoryLongPress
} from "./seat-history-modal.js";
import {
  initGlobalMobileSeatAddModal,
  openGlobalMobileSeatAddModal
} from "./mobile-seat-add-modal.js";
import {
  setWaitingRowSelection,
  syncSelectedWaitingFromMyOperatorPick,
  syncMyWaitingPick
} from "./waiting-picks.js";
import { refreshGlobalLayoutAlignButtonState } from "./canvas-viewport.js";
import { releaseStuckGlobalLayoutMutationFlags } from "./layout-mutation-guard.js";
import { isEmptyPerson } from "./utils.js";
import { getGlobalRedoCount, getGlobalUndoCount } from "./undo-stack.js";

const GLOBAL_SEAT_DOUBLE_ACTIVATE_MS = 350;

function seatWriteFailureMessage(err, fallback = "저장에 실패했습니다.") {
  const msg = String(err?.message || "").trim();
  if (msg === "seat_mutation_busy") return "다른 좌석 저장이 끝나지 않았습니다. 잠시 후 다시 시도해 주세요.";
  if (msg === "write_timeout") return "저장 응답이 없어 취소했습니다. 화면 아래 '연결 새로고침'을 눌러 주세요.";
  return fallback + assignSeatFailureHint(err);
}

function assignSeatFailureHint(err) {
  const code = String(err?.code || "").trim();
  if (code === "resource-exhausted") {
    return "\n\nFirestore 요청 한도를 초과했습니다. 10~30초 후 다시 시도해 주세요.";
  }
  if (code === "failed-precondition" || code === "unavailable") {
    return "\n\n네트워크·Safari 연결 문제이거나 저장 순서 오류일 수 있습니다. 잠시 후 다시 시도해 주세요.";
  }
  return "";
}

function isMultiSelectPointer(e) {
  return !!(e && (e.ctrlKey || e.metaKey));
}

function findSeatBoxEl(innerRoot, seatId) {
  const sid = String(seatId || "").trim();
  if (!sid || !innerRoot) return null;
  return (
    Array.from(innerRoot.querySelectorAll(".seat-box[data-seat-id]")).find(
      (node) => String(node.getAttribute("data-seat-id") || "").trim() === sid
    ) || null
  );
}

function runGlobalMobileAddSeat() {
  void openGlobalMobileSeatAddModal();
}

async function runGlobalMobileAddWaiting() {
  GL.mobileSheet?.classList.remove("open");
  const name = prompt("대기자 이름", "");
  if (name === null) return;
  try {
    await addManualWaitingByName(name);
  } catch (err) {
    console.error("addManualWaitingByName error:", err);
    alert("대기 추가에 실패했습니다.");
  }
}

/** 관리자 로그인 후 하단 시트 버튼 표시 */
export function syncGlobalLayoutMobileChrome() {
  const show = canManageGlobalLayoutOps();
  if (GL.mobileAddSeatBtn) GL.mobileAddSeatBtn.style.display = show ? "" : "none";
  if (GL.mobileAddWaitingBtn) GL.mobileAddWaitingBtn.style.display = show ? "" : "none";
}

function applyCanvasSeatSelectionClick(seatId, multi) {
  const sid = String(seatId || "").trim();
  if (!sid) return;
  if (multi) {
    if (GL.selectedSeatIds.has(sid)) GL.selectedSeatIds.delete(sid);
    else GL.selectedSeatIds.add(sid);
    return;
  }
  if (GL.selectedSeatIds.size === 1 && GL.selectedSeatIds.has(sid)) {
    GL.selectedSeatIds.clear();
  } else {
    GL.selectedSeatIds.clear();
    GL.selectedSeatIds.add(sid);
  }
}

export function bindGlobalLayoutEventHandlers() {
  if (GL._globalLayoutEventsBound) return;
  GL._globalLayoutEventsBound = true;

  wireDealerFinderOnce();
  wireKeyboardShortcutsOnce();
  initGlobalSeatEditModal();
  initGlobalSeatHistoryModal();
  initGlobalMobileSeatAddModal();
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

  GL.panelContent?.addEventListener("click", async (e) => {
    releaseStuckGlobalLayoutMutationFlags();
    const selectSeatRowEarly = e.target.closest("[data-select-seat]");
    if (
      selectSeatRowEarly &&
      !e.target.closest("[data-assign-seat],[data-clear-seat],[data-delete-seat],[data-rename-seat]")
    ) {
      const sid = String(selectSeatRowEarly.getAttribute("data-select-seat") || "").trim();
      if (sid && tryOpenSeatHistoryFromPersonClick(e, sid)) return;
    }

    if (!canManageGlobalLayoutOps()) return;

    if (e.target.closest("#addSeatToolbarBtn")) {
      // PC 캔버스: 바로 왼쪽 위(0,0)에 만들지 않고 Seat 배치 칸을 켜서 놓을 자리를 고르게 한다
      if (!layoutIsMobile() && GL.app?.querySelector(".pc-canvas .canvas-inner")) {
        setSeatPlaceMode(true);
        showToast("점선 칸을 눌러 Seat 을 놓을 자리를 고르세요. (Esc 로 끄기)");
        return;
      }
      try {
        await addGlobalSeat();
        renderSeatPanel();
      } catch (err) {
        console.error("addGlobalSeat error:", err);
        if (String(err?.code || "").includes("permission-denied")) {
          alert("좌석 생성 권한이 없습니다. Firestore Rules(global_seats) 배포를 확인해주세요.");
        } else {
          alert("좌석 생성에 실패했습니다.");
        }
      }
      return;
    }

    const addWaitBtn = e.target.closest("#addManualWaitingBtn");
    if (addWaitBtn) {
      try {
        await addManualWaiting();
        flushOptimisticGlobalLayoutUi();
      } catch (err) {
        console.error("addManualWaiting error:", err);
        alert("대기 추가에 실패했습니다.");
      }
      return;
    }

    const waitTabNormalBtn = e.target.closest("#waitTabNormalBtn");
    if (waitTabNormalBtn) {
      GL.waitingViewMode = "wait";
      renderWaiting(getCurrentTournamentWaiting());
      return;
    }
    const waitTabBlockBtn = e.target.closest("#waitTabBlockBtn");
    if (waitTabBlockBtn) {
      GL.waitingViewMode = "block";
      renderWaiting(getCurrentTournamentWaiting());
      return;
    }
    // "근무 전" 탭 (pre-shift.js)
    if (e.target.closest("#waitTabPreShiftBtn")) {
      GL.waitingViewMode = "preshift";
      renderWaiting(getCurrentTournamentWaiting());
      return;
    }
    const preShiftCheck = e.target.matches?.("input[data-preshift-check]") ? e.target : null;
    if (preShiftCheck) {
      if (!(GL.preShiftSelected instanceof Set)) GL.preShiftSelected = new Set();
      const id = String(preShiftCheck.getAttribute("data-preshift-check") || "");
      if (preShiftCheck.checked) GL.preShiftSelected.add(id);
      else GL.preShiftSelected.delete(id);
      renderWaiting(getCurrentTournamentWaiting());
      return;
    }
    const preShiftStartBtn = e.target.closest("[data-preshift-start]");
    if (preShiftStartBtn) {
      const id = String(preShiftStartBtn.getAttribute("data-preshift-start") || "");
      const row = getCurrentTournamentPreShift().find((w) => String(w.id || "") === id);
      if (row) {
        GL.preShiftSelected?.delete(id);
        void setPreShift([row], false);
      }
      return;
    }
    if (e.target.closest("#preShiftStartSelectedBtn")) {
      const sel = GL.preShiftSelected instanceof Set ? GL.preShiftSelected : new Set();
      const rows = getCurrentTournamentPreShift().filter((w) => sel.has(String(w.id || "")));
      if (rows.length) {
        GL.preShiftSelected = new Set();
        void setPreShift(rows, false);
      }
      return;
    }
    if (e.target.closest("#preShiftStartAllBtn")) {
      const rows = getCurrentTournamentPreShift();
      if (rows.length && confirm(`근무 전 ${rows.length}명을 모두 근무 시작할까요? (대기 맨 뒤로 들어갑니다)`)) {
        GL.preShiftSelected = new Set();
        void setPreShift(rows, false);
      }
      return;
    }

    if (e.target.closest("#openRotationSuggestBtn")) {
      openRotationSuggestModal();
      return;
    }
    if (e.target.closest("#openDealerGamesBtn")) {
      openDealerGamesModal();
      return;
    }
    if (e.target.closest("#openRotationSettingsBtn")) {
      openRotationSettingsModal();
      return;
    }
    if (e.target.closest("#openTvModeBtn")) {
      openTvMode();
      return;
    }
    if (e.target.closest("#openWorkSummaryBtn")) {
      openWorkSummaryModal();
      return;
    }

    const clearOwnOtherBtn = e.target.closest("#clearOwnOtherStagedBtn");
    if (clearOwnOtherBtn) {
      if (!canManageGlobalLayoutOps()) return;
      if (!confirm("같은 계정으로 열린 다른 창/기기의 임시 배치와 선택을 지울까요?\n(그 창이 열려 있으면 그 창의 임시 배치도 함께 취소됩니다)")) return;
      clearOwnOtherBtn.disabled = true;
      try {
        const [count] = await Promise.all([clearOwnOtherSessionStaged(), reclaimMyPickFromOtherWindow()]);
        showToast(count ? `내 다른 창 임시 배치 ${count}건을 정리했습니다.` : "내 다른 창 선택을 정리했습니다.");
      } catch (err) {
        console.error("clearOwnOtherSessionStaged error:", err);
        alert("정리에 실패했습니다. 잠시 후 다시 시도해 주세요.");
      } finally {
        clearOwnOtherBtn.disabled = false;
      }
      return;
    }

    const confirmAssignBtn = e.target.closest("#waitConfirmAssignBtn");
    const confirmAssignNowBtn = e.target.closest("#waitConfirmAssignNowBtn");
    if (confirmAssignBtn || confirmAssignNowBtn) {
      const btn = confirmAssignBtn || confirmAssignNowBtn;
      const immediate = !!confirmAssignNowBtn;
      if (!hasPendingSeatAssignments() || btn.disabled) return;
      if (immediate && !confirm("즉시확인 — 0~10분 예약 없이 지금 바로 교대를 확정하고 근무자에게 즉시 알림을 보냅니다. 계속할까요?")) {
        return;
      }
      btn.disabled = true;
      // 저장 진행/결과를 바로 보여준다 — 예전엔 성공해도 아무 표시가 없어 됐는지 알 수 없었다.
      const label = immediate ? "즉시확인" : "배치확인";
      showToast(`${label} 저장 중… (${GL.pendingSeatAssignments.size}명)`, { tone: "busy", durationMs: 0 });
      try {
        const { confirmedCount, failed } = await confirmAllPendingSeatAssignments({ immediate });
        if (!failed.length) {
          showToast(`✓ ${label} 완료 · ${confirmedCount}명 저장됨`);
        } else {
          showToast(`${label}: ${confirmedCount}명 저장, ${failed.length}명 실패`, { tone: "warn", durationMs: 5000 });
        }
        if (failed.length) {
          const lines = failed.map(({ waiting, err }) => {
            const msg = String(err?.message || "").trim();
            if (msg === "same_person_noop") return `${waiting.name || waiting.uid}: 이미 그 Seat에 있습니다.`;
            if (msg === "waiting_blocked") return `${waiting.name || waiting.uid}: BLOCK 상태라 배치할 수 없습니다.`;
            if (msg === "waiting_not_found") return `${waiting.name || waiting.uid}: 대기자가 이미 처리되었습니다.`;
            if (msg === "seat_not_found") return `${waiting.name || waiting.uid}: Seat 정보를 찾을 수 없습니다.`;
            if (msg === "seat_mutation_busy" || msg === "write_timeout") {
              return `${waiting.name || waiting.uid}: ${seatWriteFailureMessage(err, "배치 실패")}`;
            }
            return `${waiting.name || waiting.uid}: 배치 실패${assignSeatFailureHint(err)}`;
          });
          alert(`${confirmedCount}건 확정, ${failed.length}건 실패:\n${lines.join("\n")}`);
        }
      } catch (err) {
        console.error("confirmAllPendingSeatAssignments error:", err);
        showToast(`${label} 실패 — 다시 시도해 주세요.`, { tone: "warn", durationMs: 5000 });
      } finally {
        renderSeats(GL.globalSeats);
        renderWaiting(getCurrentTournamentWaiting());
      }
      return;
    }

    const sortSeatOrderBtn = e.target.closest("#sortSeatOrderBtn");
    if (sortSeatOrderBtn) {
      GL.seatSortMode = "seat";
      renderSeatPanel();
      return;
    }
    const sortSeatTimeBtn = e.target.closest("#sortSeatTimeBtn");
    if (sortSeatTimeBtn) {
      GL.seatSortMode = "time";
      renderSeatPanel();
      return;
    }

    const renameSeatBtn = e.target.closest("[data-rename-seat]");
    if (renameSeatBtn) {
      const sid = String(renameSeatBtn.getAttribute("data-rename-seat") || "");
      if (!sid) return;
      openSeatEditModal(sid);
      return;
    }

    const clearSeatBtn = e.target.closest("[data-clear-seat]");
    if (clearSeatBtn) {
      const sid = String(clearSeatBtn.getAttribute("data-clear-seat") || "").trim();
      if (!sid) return;
      const seat = getSeatById(sid);
      if (!seat || isEmptyPerson(String(seat.person || "").trim())) return;
      if (!confirm("이 Seat에서 사람을 뺄까요?")) return;
      try {
        await clearSeat(sid);
      } catch (err) {
        console.error("clearSeat error:", err);
        alert(seatWriteFailureMessage(err, "Seat 비우기에 실패했습니다."));
      }
      return;
    }

    const assignBtn = e.target.closest("[data-assign-seat]");
    if (assignBtn) {
      syncSelectedWaitingFromMyOperatorPick();
      if (!String(GL.selectedWaitingId || "").trim()) return;
      const sid = String(assignBtn.getAttribute("data-assign-seat") || "");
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

    const deleteSeatBtn = e.target.closest("[data-delete-seat]");
    if (deleteSeatBtn) {
      const sid = String(deleteSeatBtn.getAttribute("data-delete-seat") || "").trim();
      const docId = String(deleteSeatBtn.getAttribute("data-delete-doc") || "").trim();
      if (!sid && !docId) return;
      if (!confirm("이 좌석을 삭제하시겠습니까?")) return;
      try {
        await deleteGlobalSeat(sid, { firestoreDocId: docId });
        flushOptimisticGlobalLayoutUi();
      } catch (err) {
        console.error("deleteGlobalSeat error:", err);
        alert("좌석 삭제에 실패했습니다.");
      }
      return;
    }

    const selectSeatRow = e.target.closest("[data-select-seat]");
    if (
      selectSeatRow &&
      !e.target.closest("[data-assign-seat],[data-clear-seat],[data-delete-seat],[data-rename-seat]")
    ) {
      const sid = String(selectSeatRow.getAttribute("data-select-seat") || "");
      if (sid) {
        applyCanvasSeatSelectionClick(sid, isMultiSelectPointer(e));
        renderSeatPanel();
        renderSeats(GL.globalSeats);
        refreshGlobalLayoutAlignButtonState();
      }
      return;
    }

    const callBtn = e.target.closest("[data-call-wid]");
    if (callBtn) {
      // 대기 딜러 호출 — 배치 알림과 같은 방식(푸시 + 딜러 화면 모달)으로 알린다
      const wid = String(callBtn.getAttribute("data-call-wid") || "").trim();
      const found = (GL.globalWaiting || []).find((x) => String(x?.id || "").trim() === wid);
      const w = {
        uid: String(callBtn.getAttribute("data-call-uid") || found?.uid || "").trim(),
        name: String(callBtn.getAttribute("data-call-name") || found?.name || "").trim()
      };
      const uid = w.uid;
      if (!uid) {
        showToast("계정이 없는 대기자는 호출할 수 없습니다.", { tone: "warn" });
        return;
      }
      if (callBtn.disabled) return;
      callBtn.disabled = true;
      try {
        await sendDealerCall({
          uid,
          name: String(w?.name || "").trim(),
          tournamentId: GL.tournamentId,
          calledByUid: String(GL.currentUser?.uid || "").trim(),
          calledByName: getOperatorDisplayName(GL.userProfile, GL.currentUser)
        });
        showToast(`📣 ${String(w?.name || "").trim() || "딜러"} 호출 알림 보냄`);
        callBtn.textContent = "호출됨";
      } catch (err) {
        console.error("sendDealerCall:", err);
        showToast("호출 실패 — 다시 시도해 주세요.", { tone: "warn", durationMs: 4000 });
      } finally {
        // 연타 방지 — 잠시 뒤 다시 누를 수 있게
        setTimeout(() => {
          callBtn.disabled = false;
          callBtn.textContent = "호출";
        }, 5000);
      }
      return;
    }

    const deleteWaitBtn = e.target.closest("[data-delete-wid]");
    if (deleteWaitBtn) {
      const widToDelete = String(deleteWaitBtn.getAttribute("data-delete-wid") || "");
      if (!widToDelete) return;
      if (!confirm("대기자를 삭제하시겠습니까?")) return;
      await removeManualWaiting(widToDelete);
      return;
    }

    if (e.target.closest(".wait-check-slot, input[data-block-wid]")) return;

    const row = e.target.closest("[data-wid]");
    if (!row) return;
    const wid = String(row.getAttribute("data-wid") || "");
    if (!wid) return;
    setWaitingRowSelection(wid);
  });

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

  // 폴더블 독(아래 대기·Seat 패널) 접기·펼치기
  const dockToggle = document.getElementById("glDockToggle");
  const applyDockCollapsed = (collapsed) => {
    document.body.classList.toggle("gl-dock-collapsed", collapsed);
    dockToggle?.setAttribute("aria-expanded", collapsed ? "false" : "true");
    const label = dockToggle?.querySelector(".gl-dock-toggle__label");
    if (label) label.textContent = collapsed ? "대기 · Seat 펼치기" : "대기 · Seat 접기 · 끌어서 높이 조절";
  };
  // 처음엔 항상 아래로 숨겨 둔다 — 손잡이(-)를 탭하거나 끌어 올리면 펼쳐진다.
  applyDockCollapsed(true);
  const toggleDockCollapsed = () => {
    applyDockCollapsed(!document.body.classList.contains("gl-dock-collapsed"));
  };
  // 딜러 찾기에서 대기자를 고르면 접힌 독을 펼친다 (dealer-finder.js goToWaiting)
  GL.expandDock = () => {
    if (document.body.classList.contains("gl-dock-collapsed")) applyDockCollapsed(false);
  };

  // 손잡이를 위아래로 끌면 독 높이 조절(화면의 25~80%), 그냥 탭하면 접기·펼치기
  const DOCK_HEIGHT_KEY = "hanpit_gl_dock_height_ratio_v1";
  const applyDockHeightRatio = (ratio) => {
    const r = Math.min(0.8, Math.max(0.25, Number(ratio) || 0));
    if (!r) return;
    document.body.style.setProperty("--gl-dock-h", `${Math.round(r * 1000) / 10}vh`);
  };
  try {
    const saved = Number(localStorage.getItem(DOCK_HEIGHT_KEY));
    if (saved) applyDockHeightRatio(saved);
  } catch {
    /* ignore */
  }
  let dockDrag = null;
  dockToggle?.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    dockDrag = { id: e.pointerId, y: e.clientY, moved: false, ratio: 0 };
    try {
      dockToggle.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  });
  dockToggle?.addEventListener("pointermove", (e) => {
    if (!dockDrag || e.pointerId !== dockDrag.id) return;
    if (!dockDrag.moved && Math.abs(e.clientY - dockDrag.y) < 8) return;
    if (!dockDrag.moved) {
      dockDrag.moved = true;
      if (document.body.classList.contains("gl-dock-collapsed")) toggleDockCollapsed();
      GL.pcPanel?.style.setProperty("transition", "none");
    }
    const vh = window.innerHeight || 1;
    dockDrag.ratio = (vh - e.clientY) / vh;
    applyDockHeightRatio(dockDrag.ratio);
  });
  const endDockDrag = (e) => {
    if (!dockDrag || e.pointerId !== dockDrag.id) return;
    const drag = dockDrag;
    dockDrag = null;
    GL.pcPanel?.style.removeProperty("transition");
    if (!drag.moved) {
      if (e.type === "pointerup") toggleDockCollapsed();
      return;
    }
    try {
      localStorage.setItem(DOCK_HEIGHT_KEY, String(Math.min(0.8, Math.max(0.25, drag.ratio))));
    } catch {
      /* ignore */
    }
  };
  dockToggle?.addEventListener("pointerup", endDockDrag);
  dockToggle?.addEventListener("pointercancel", endDockDrag);

  // 폴더블 독 모드 — 상단 메뉴(topbar)는 기본 숨김(css/global-layout.css). TOPIC 줄을 탭하거나
  // 아래로 끌면 내려오고, 위로 밀거나 바깥을 누르거나 8초간 손대지 않으면 다시 숨는다.
  const topbarEl = document.querySelector(".topbar");
  const TOPBAR_AUTO_HIDE_MS = 8000;
  let topbarHideTimer = 0;
  const setTopbarOpen = (open) => {
    window.clearTimeout(topbarHideTimer);
    document.body.classList.toggle("gl-topbar-open", open);
    if (open) topbarHideTimer = window.setTimeout(() => setTopbarOpen(false), TOPBAR_AUTO_HIDE_MS);
  };
  const watchTopbarSwipe = (el, { dir, onTap }) => {
    let start = null;
    el?.addEventListener("pointerdown", (e) => {
      start = { id: e.pointerId, y: e.clientY, done: false };
    });
    el?.addEventListener("pointermove", (e) => {
      if (!start || start.done || e.pointerId !== start.id) return;
      const dy = e.clientY - start.y;
      if (dir > 0 ? dy > 24 : dy < -24) {
        start.done = true;
        setTopbarOpen(dir > 0);
      }
    });
    const end = (e) => {
      if (!start || e.pointerId !== start.id) return;
      const s = start;
      start = null;
      if (!s.done && e.type === "pointerup" && onTap) onTap();
    };
    el?.addEventListener("pointerup", end);
    el?.addEventListener("pointercancel", end);
  };
  watchTopbarSwipe(document.getElementById("topicBar"), { dir: 1, onTap: () => setTopbarOpen(true) });
  watchTopbarSwipe(topbarEl, { dir: -1 });
  document.addEventListener(
    "pointerdown",
    (e) => {
      if (!document.body.classList.contains("gl-topbar-open")) return;
      if (topbarEl?.contains(e.target)) {
        setTopbarOpen(true); // 메뉴 안에서 조작 중이면 자동 숨김 타이머 연장
        return;
      }
      if (document.getElementById("topicBar")?.contains(e.target)) return;
      setTopbarOpen(false);
    },
    true
  );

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
    if (layoutIsMobile()) {
      void runGlobalMobileAddSeat();
      return;
    }
    // PC: Seat 추가 줄은 없어졌다 — 캔버스 칸을 눌러 만드는 배치 모드로
    setSeatPlaceMode(true);
  });

  GL.mobileAddWaitingBtn?.addEventListener("click", () => {
    if (!canManageGlobalLayoutOps()) return;
    if (layoutIsMobile()) {
      void runGlobalMobileAddWaiting();
      return;
    }
    GL.activeTab = "wait";
    setPanelOpen(true);
    renderWaiting(getCurrentTournamentWaiting());
    requestAnimationFrame(() => document.getElementById("manualWaitingNameInput")?.focus());
  });

  // 화면 크기에 맞춰 목록형 ↔ 캔버스(독) 전환. iOS PWA 는 백그라운드로 나갈 때 잠깐 작은 크기로
  // resize 를 보내고, 돌아올 때는 resize 없이 원래 크기로 복귀하는 경우가 있어서 — 그대로 두면
  // 폴더블에서 목록형에 갇혀 아래 대기·Seat 독이 사라진다. 포그라운드 복귀 때도 다시 맞춘다.
  let lastLayoutMobile = layoutIsMobile();
  const syncLayoutModeToViewport = () => {
    const mobile = layoutIsMobile();
    const changed = mobile !== lastLayoutMobile;
    lastLayoutMobile = mobile;
    GL.mobileSheet?.classList.remove("open");
    if (mobile) setPanelOpen(false);
    else if (changed) setPanelOpen(true);
    renderSeats(GL.globalSeats);
    if (!mobile) refreshGlobalLayoutPcOpsPanel();
  };
  window.addEventListener("resize", syncLayoutModeToViewport);
  const resyncLayoutModeOnResume = () => {
    if (document.visibilityState === "hidden") return;
    const recheck = () => {
      if (layoutIsMobile() !== lastLayoutMobile) syncLayoutModeToViewport();
    };
    requestAnimationFrame(recheck);
    window.setTimeout(recheck, 300);
    window.setTimeout(recheck, 1000);
  };
  document.addEventListener("visibilitychange", resyncLayoutModeOnResume);
  window.addEventListener("pageshow", resyncLayoutModeOnResume);
  window.addEventListener("focus", resyncLayoutModeOnResume);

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
      moved: false
    };
    box.setPointerCapture?.(e.pointerId);
  });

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
      if (!isEmptyPerson(String(seat.incomingPerson || "").trim())) {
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

  syncGlobalLayoutMobileChrome();
}
