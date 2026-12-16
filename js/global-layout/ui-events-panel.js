/** 통합 배치도 오른쪽 패널(대기·Seat 목록) 버튼 클릭 처리 — ui-events.js 에서 분리 */
import { GL } from "./state.js";
import { showToast } from "../shared/toast.js";
import { setSeatPlaceMode } from "./seat-place-grid.js";
import { openRotationSuggestModal, openWorkSummaryModal } from "./ops-insights.js";
import { openTvMode } from "./tv-mode.js";
import { openRotationSettingsModal } from "./rotation-settings.js";
import { openOpsAuditModal } from "./ops-audit-modal.js";
import { openDealerGamesModal } from "./dealer-games.js";
import { clearOwnOtherSessionStaged } from "./remote-staged-seats.js";
import {
  getOperatorDisplayName,
  reclaimMyPickFromOtherWindow,
  setWaitingRowSelection,
  syncSelectedWaitingFromMyOperatorPick
} from "./waiting-picks.js";
import { sendDealerCall } from "../shared/dealer-call.js";
import { layoutIsMobile } from "../layout/layout-main-route-env.js";
import {
  getSeatById,
  renderSeatPanel,
  renderSeats,
  renderWaiting
} from "./panel-ui.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import { getCurrentTournamentPreShift, getCurrentTournamentWaiting, resolveSelectedWaitingForAssign } from "./waiting.js";
import { setPreShift } from "./pre-shift.js";
import { confirmAllPendingSeatAssignments, hasPendingSeatAssignments, stagePendingSeatAssignment } from "./pending-seat-assignments.js";
import { flushOptimisticGlobalLayoutUi } from "./optimistic-seat-mutation.js";
import {
  addGlobalSeat,
  addManualWaiting,
  clearSeat,
  deleteGlobalSeat,
  removeManualWaiting
} from "./firestore-ops.js";
import { openSeatEditModal } from "./seat-edit-modal.js";
import { tryOpenSeatHistoryFromPersonClick } from "./seat-history-modal.js";
import { refreshGlobalLayoutAlignButtonState } from "./canvas-viewport.js";
import { releaseStuckGlobalLayoutMutationFlags } from "./layout-mutation-guard.js";
import { isEmptyPerson } from "./utils.js";
import {
  applyCanvasSeatSelectionClick,
  assignSeatFailureHint,
  isMultiSelectPointer,
  seatWriteFailureMessage
} from "./ui-events-helpers.js";

/** 오른쪽 패널(대기·Seat 목록) 버튼 클릭 처리 — bindGlobalLayoutEventHandlers 에서 분리 */
export function bindPanelActionEvents() {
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
    if (e.target.closest("#waitToolsMoreBtn")) {
      // 패널 전체를 다시 그리지 않고 펼침만 바꾼다 — GL 값은 다음 패널 렌더 때 유지용
      GL.waitToolsOpen = !GL.waitToolsOpen;
      const wrap = e.target.closest(".wait-tools");
      wrap?.classList.toggle("is-more-open", GL.waitToolsOpen);
      const more = wrap?.querySelector("#waitToolsMoreBtn");
      if (more) {
        more.textContent = GL.waitToolsOpen ? "접기" : "더보기";
        more.setAttribute("aria-expanded", GL.waitToolsOpen ? "true" : "false");
      }
      return;
    }
    if (e.target.closest("#openOpsAuditBtn")) {
      openOpsAuditModal();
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
            if (msg === "assignee_checked_out") return `${waiting.name || waiting.uid}: 방금 퇴근 처리되어 배치하지 않았습니다.`;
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
}
