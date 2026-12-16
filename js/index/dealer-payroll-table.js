/**
 * 전체 딜러 인건비 표 — 대회 전체 딜러의 정산일별 인건비를 한 화면에서 봅니다.
 * dealer_attendance_logs 를 대회 전체로 한 번에 불러와 딜러별로 묶은 뒤,
 * 이미 만들어둔 computeMyTournamentWorkSummary / buildPayBreakdown 을 그대로 재사용합니다.
 *
 * 속도: 로그/인건비설정 조회(prefetchPayrollData)는 출석·로스터 로딩과 서로 의존성이 없으므로
 * main.js 에서 동시에 시작합니다 — 두 그룹의 Firestore 조회를 순차가 아니라 병렬로 실행해
 * 첫 렌더까지의 대기 시간을 줄입니다.
 */
import { getTournamentId } from "./core-utils.js";
import { IX, refreshIndexDomRefs } from "./state.js";
import { getAdminAttendanceList } from "./dealer-attendance-admin-list.js";
import { loadAllPayProfilesForTournament } from "./dealer-pay-profile.js";
import { PAYROLL_VIEW_PAY, PAYROLL_VIEW_HOURS, renderPayrollTableHtml } from "./payroll-render.js";
import { fetchAllTournamentLogs, groupLogsByUid, buildPayrollRows, collectDayKeys } from "./payroll-data.js";
import { exportPayrollExcel } from "./payroll-export.js";

export function createPayrollTableView({ bodyEl, searchEl, exportEl, tabsEl } = {}) {
  let payrollRows = [];
  let payrollDayKeys = [];
  let payrollLoading = false;
  let prefetchPromise = null;
  let viewMode = PAYROLL_VIEW_PAY;

  function resolveTabsEl() {
    return tabsEl || document.getElementById("payrollViewTabs");
  }

  function syncTabState() {
    resolveTabsEl()?.querySelectorAll("[data-payroll-view]").forEach((btn) => {
      const active = btn.dataset.payrollView === viewMode;
      btn.classList.toggle("active", active);
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
  }

  function setViewMode(next) {
    const mode = String(next || "").trim();
    if (mode !== PAYROLL_VIEW_PAY && mode !== PAYROLL_VIEW_HOURS) return;
    if (mode === viewMode) return;
    viewMode = mode;
    renderPayrollTable();
  }

  function renderPayrollTable() {
    renderPayrollTableHtml({
      bodyEl,
      searchEl,
      payrollRows,
      payrollDayKeys,
      payrollLoading,
      viewMode
    });
    syncTabState();
  }

  function setLoading() {
    payrollLoading = true;
    renderPayrollTable();
  }

  /**
   * dealer_attendance_logs / dealer_pay_profiles 조회를 즉시 시작합니다.
   * getAdminAttendanceList() 에 필요한 출석·로스터 로딩과는 서로 무관하므로
   * 호출자(main.js)가 이 두 그룹을 동시에 시작해 대기 시간을 줄일 수 있습니다.
   */
  function prefetchPayrollData(tournamentId = getTournamentId()) {
    if (!prefetchPromise) {
      prefetchPromise = tournamentId
        ? Promise.all([fetchAllTournamentLogs(tournamentId), loadAllPayProfilesForTournament()])
        : Promise.resolve([[], new Map()]);
    }
    return prefetchPromise;
  }

  async function loadPayrollTable() {
    payrollLoading = true;
    renderPayrollTable();

    const tournamentId = getTournamentId();
    if (!tournamentId) {
      payrollLoading = false;
      renderPayrollTable();
      return;
    }

    const [logs, profileMap] = await prefetchPayrollData(tournamentId);

    const adminList = getAdminAttendanceList();
    const logsByUid = groupLogsByUid(logs);
    payrollRows = buildPayrollRows(adminList, logsByUid, profileMap);
    payrollDayKeys = collectDayKeys(payrollRows);

    payrollLoading = false;
    renderPayrollTable();
  }

  async function handleExportClick() {
    if (!exportEl || exportEl.disabled) return;
    if (!payrollRows.length) {
      alert("내보낼 데이터가 없습니다.");
      return;
    }

    const prevText = exportEl.textContent;
    exportEl.disabled = true;
    exportEl.textContent = "내보내는 중…";
    try {
      const ok = await exportPayrollExcel(payrollRows, payrollDayKeys, searchEl?.value || "");
      if (!ok) alert("내보낼 데이터가 없습니다.");
    } catch (err) {
      console.warn("payroll excel export:", err);
      alert("엑셀 파일을 만드는 중 문제가 발생했습니다. 잠시 후 다시 시도해 주세요.");
    } finally {
      exportEl.disabled = false;
      exportEl.textContent = prevText;
    }
  }

  function bindExportButton(el = exportEl) {
    if (!el || el.dataset.payrollExportBound === "1") return;
    el.dataset.payrollExportBound = "1";
    el.addEventListener("click", (e) => {
      e.preventDefault();
      void handleExportClick();
    });
  }

  function bindViewTabs(el = resolveTabsEl()) {
    if (!el || el.dataset.payrollTabsBound === "1") return;
    el.dataset.payrollTabsBound = "1";
    el.querySelectorAll("[data-payroll-view]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        setViewMode(btn.dataset.payrollView);
      });
    });
  }

  searchEl?.addEventListener("input", () => renderPayrollTable());
  bindViewTabs();
  bindExportButton(exportEl);

  return {
    loadPayrollTable,
    renderPayrollTable,
    prefetchPayrollData,
    setLoading,
    exportPayrollExcel: handleExportClick,
    bindExportButton,
    bindViewTabs
  };
}

export function buildPayrollPageHref(tournamentId = "") {
  const tid = String(tournamentId || getTournamentId() || "").trim();
  if (!tid) return "./payroll.html";
  return `./payroll.html?tournamentId=${encodeURIComponent(tid)}`;
}

let payrollPageNavBound = false;

export function setupPayrollPageNav() {
  refreshIndexDomRefs();
  if (payrollPageNavBound) return;
  if (!IX.payrollTableBtn) return;
  payrollPageNavBound = true;
  IX.payrollTableBtn.addEventListener("click", () => {
    const tid = getTournamentId();
    if (!tid) {
      alert("대회 정보가 없습니다.");
      return;
    }
    sessionStorage.setItem("tournamentId", tid);
    location.href = buildPayrollPageHref(tid);
  });
}
