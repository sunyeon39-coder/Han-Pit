/** index 화면 버튼·모달 연결 (boot 의 await 와 상관없이 먼저 건다) + 알림 켜기 버튼 — main.js 에서 분리 */
import { ensureCardGamesWatch, wireFormGameRowOnce, renderFormGameRow } from "./event-card-games.js";
import { auth } from "../firebase.js";
import { canShowTournamentOpsUi } from "../shared/tournament-ops-access.js";
import { openModal, closeModal } from "../shared/dom-utils.js";
import { openDatetimeScrollPicker } from "../shared/datetime-scroll-picker.js";
import { getTournamentId, resolveRelativePage } from "./core-utils.js";
import { IX, refreshIndexDomRefs } from "./state.js";
import {
  loadEvents,
  populateEventSelect,
  renderEventAdminList,
  syncSelectedEventForm,
  resetEventForm,
  makeNextEventDefaults,
  saveEventCard,
  deleteEventCardCurrent
} from "./event-cards.js";
import {
  loadDealerAttendanceOnce,
  renderDealerOps,
  updateDealerAdminList,
  setupAttendanceLogEvents,
  setupWorkSummaryEvents,
  adjustMyCheckedInAt,
  adjustMyCheckedOutAt
} from "./dealer-attendance.js";
import { getDerivedAttendance } from "./dealer-attendance-derived.js";
import { getNowMs } from "./dealer-attendance-format.js";
import { setupPayrollPageNav } from "./dealer-payroll-table.js";
import { wireSeatMapListeners } from "./seat-map.js";
import { alertFcmRegistrationResult, registerFcmWebPushAndSave, syncPushOfferButton } from "../shared/fcm-web-push.js";
import { bindDealerOpsActionEvents } from "./index-dealer-ops-actions.js";
import { bindIndexGlobalLayoutNav } from "./index-global-layout-nav.js";

const ATTENDANCE_LOG_RETENTION_MS = 45 * 24 * 60 * 60 * 1000;

export function wireIndexPageControls() {
  refreshIndexDomRefs();

  // 모달 닫기/이벤트 바인딩은 boot의 await(loadEvents 등)에 의존하지 않도록
  // 동기 와이어링 시점에 먼저 걸어 둔다. (Firestore 정체로 boot가 멈춰도 닫기 동작 보장)
  setupAttendanceLogEvents();
  setupWorkSummaryEvents();
  setupPayrollPageNav();

  IX.dealerOpsMount?.addEventListener("click", async (e) => {
    const checkInBtn = e.target.closest("[data-edit-check-in]");
    const checkOutBtn = e.target.closest("[data-edit-check-out]");
    if (!checkInBtn && !checkOutBtn) return;

    const user = auth.currentUser;
    if (!user) return;

    const tid = getTournamentId();
    const t = IX.currentTournament;
    const tournamentMeta = t ? { id: t.id, name: t.name, logoText: t.logoText } : null;
    if (
      !canShowTournamentOpsUi(
        user.email,
        IX.currentUserProfile,
        tid,
        tournamentMeta,
        user.uid
      )
    ) {
      return;
    }

    const me = getDerivedAttendance(user);
    const now = getNowMs();
    const isCheckIn = !!checkInBtn;
    const initialMs = isCheckIn ? Number(me?.checkedInAt || 0) : Number(me?.checkedOutAt || 0);
    if (!initialMs) return;

    try {
      const pickedMs = await openDatetimeScrollPicker({
        initialMs: initialMs > 0 ? initialMs : now,
        minMs: now - ATTENDANCE_LOG_RETENTION_MS,
        maxMs: now,
        title: isCheckIn ? "출근 시각" : "퇴근 시각"
      });
      if (pickedMs == null) return;

      const ok = isCheckIn
        ? await adjustMyCheckedInAt(pickedMs)
        : await adjustMyCheckedOutAt(pickedMs);
      if (ok) {
        await loadDealerAttendanceOnce();
        renderDealerOps();
      }
    } catch (err) {
      console.error("adjust attendance time picker error:", err);
    }
  });

  IX.backBtn?.addEventListener("click", () => {
    sessionStorage.removeItem("boxId");
    location.href = resolveRelativePage("hub.html");
  });

  bindIndexGlobalLayoutNav();

  IX.eventAdminBtn?.addEventListener("click", () => {
    wireFormGameRowOnce();
    ensureCardGamesWatch(onCardGamesChangedInAdmin);
    populateEventSelect();
    renderEventAdminList();
    openModal(IX.eventAdminModal);
    void loadEvents().then(() => {
      populateEventSelect();
      renderEventAdminList();
    });
  });

  IX.closeEventAdminBtn?.addEventListener("click", () => {
    closeModal(IX.eventAdminModal);
  });

  IX.eventAdminModal?.addEventListener("click", (e) => {
    if (e.target === IX.eventAdminModal) {
      closeModal(IX.eventAdminModal);
    }
  });

  IX.eventCardSelect?.addEventListener("change", syncSelectedEventForm);

  IX.newEventCardBtn?.addEventListener("click", () => {
    resetEventForm();
    makeNextEventDefaults();
  });

  IX.saveEventCardBtn?.addEventListener("click", saveEventCard);
  IX.deleteEventCardBtn?.addEventListener("click", deleteEventCardCurrent);

  IX.eventCardList?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-pick-id]");
    if (!btn) return;

    IX.eventCardSelect.value = btn.dataset.pickId;
    syncSelectedEventForm();
  });

  IX.dealerOpsMount?.addEventListener("compositionstart", (e) => {
    if (e.target.closest("[data-dealer-search]")) {
      IX.dealerSearchComposing = true;
    }
  });

  IX.dealerOpsMount?.addEventListener("compositionend", (e) => {
    const searchEl = e.target.closest("[data-dealer-search]");
    if (!searchEl) return;

    IX.dealerSearchComposing = false;
    IX.dealerAdminUi.search = String(searchEl.value || "");
    updateDealerAdminList();
  });

  IX.dealerOpsMount?.addEventListener("input", (e) => {
    const searchEl = e.target.closest("[data-dealer-search]");
    if (!searchEl) return;
    if (IX.dealerSearchComposing) return;

    IX.dealerAdminUi.search = String(searchEl.value || "");
    updateDealerAdminList();
  });

  IX.dealerOpsMount?.addEventListener("change", (e) => {
    const filterEl = e.target.closest("[data-dealer-filter]");
    if (filterEl) {
      IX.dealerAdminUi.status = String(filterEl.value || "all");
      updateDealerAdminList();
      return;
    }

    const sortEl = e.target.closest("[data-dealer-sort]");
    if (sortEl) {
      IX.dealerAdminUi.sort = String(sortEl.value || "name");
      updateDealerAdminList();
    }
  });

  bindDealerOpsActionEvents();

  try {
    wireSeatMapListeners();
  } catch (err) {
    console.error("wireSeatMapListeners (index) error:", err);
  }

  bindIndexPushUiOnce();
}

function bindIndexPushUiOnce() {
  const btn = IX.enablePushBtn;
  if (!btn || btn.dataset.indexPushBound === "1") return;
  btn.dataset.indexPushBound = "1";
  btn.addEventListener("click", async () => {
    const u = auth.currentUser;
    if (!u?.uid) {
      alert("로그인을 확인하는 중입니다. 잠시 후 다시 눌러 주세요.");
      return;
    }
    const r = await registerFcmWebPushAndSave(u.uid);
    alertFcmRegistrationResult(r);
    syncPushOfferButton(btn, u.uid);
  });
}

/** 게임 설정이 바뀌면(다른 관리자 · 게임 추가) 카드 관리 폼 · 목록 칩 다시 */
function onCardGamesChangedInAdmin() {
  renderFormGameRow();
  renderEventAdminList();
}
