import { escapeHtml, openModal, closeModal } from "../shared/dom-utils.js";
import { IX, refreshIndexDomRefs } from "./state.js";
import { computeMyTournamentWorkSummary } from "./dealer-attendance-work-summary.js";
import { defaultPayProfile, loadPayProfile, savePayProfile } from "./dealer-pay-profile.js";
import { buildPayBreakdown } from "./dealer-attendance-pay-calc.js";
import {
  canEditWorkSummaryPay,
  canEditWorkSummarySessions,
  canViewWorkSummaryPay,
  getDerivedForWorkSummary,
  getWorkSummaryContext,
  getWorkSummarySessionsForPay,
  loadAttendanceLogsForUid,
  logsForWorkSummaryUid,
  mergeAttendanceLogs,
  withTimeout
} from "./work-summary-data.js";
import { renderPayExtraRow, renderWorkSummarySessionRow, syncWorkSummaryModalTitle } from "./work-summary-render.js";
import {
  readPayProfileFromDom,
  renderWorkSummaryPaySection,
  updateWorkSummaryPayBreakdown
} from "./work-summary-pay.js";
import {
  handleWorkSummarySessionPickerClick,
  handleWorkSummarySessionDelete,
  handleWorkSummarySessionAdd
} from "./work-summary-sessions.js";

export let workSummaryPayProfile = null;
export let workSummaryPayLoadState = "idle";
export let workSummaryPaySaveState = "idle";

function resetWorkSummaryPayState() {
  workSummaryPayProfile = null;
  workSummaryPayLoadState = "idle";
  workSummaryPaySaveState = "idle";
}

export function renderWorkSummaryModal() {
  refreshIndexDomRefs();
  const body = IX.workSummaryBody;
  if (!body) return;

  const ctx = getWorkSummaryContext();
  if (!ctx) {
    body.innerHTML = `<p class="work-summary-empty">로그인이 필요합니다.</p>`;
    return;
  }

  syncWorkSummaryModalTitle(ctx);

  const derived = getDerivedForWorkSummary(ctx);
  const logs = logsForWorkSummaryUid(ctx.uid);
  const summary = computeMyTournamentWorkSummary({ uid: ctx.uid }, logs, derived);

  const canEditPay = canEditWorkSummaryPay();
  const canEditSessions = canEditWorkSummarySessions();
  const canDeleteSession = canEditSessions && summary.sessions.length >= 2;
  const canViewPay = canViewWorkSummaryPay();
  const payProfile = workSummaryPayProfile || defaultPayProfile(ctx.uid);
  const payBreakdown = buildPayBreakdown(summary.sessions, payProfile);
  const paySection =
    !canViewPay || workSummaryPayLoadState === "idle"
      ? ""
      : renderWorkSummaryPaySection(payProfile, payBreakdown, canEditPay);

  const sessionsHead = canEditSessions
    ? `<div class="work-summary-sessions-head">
        <h3>근무 기록</h3>
        <button type="button" class="mini-btn" data-session-add>+ 근무 구간 추가</button>
      </div>`
    : "";

  const sessionRows =
    summary.sessions.length === 0
      ? `<p class="work-summary-empty">이 대회에서 집계된 근무 기록이 없습니다.</p>`
      : `<ul class="work-summary-sessions">
          ${summary.sessions.map((s) => renderWorkSummarySessionRow(s, canEditSessions, canDeleteSession)).join("")}
        </ul>`;

  body.innerHTML = `
    <div class="work-summary-metrics">
      <div class="work-summary-metric">
        <span class="work-summary-metric-label">근무 일수</span>
        <strong class="work-summary-metric-value">${escapeHtml(summary.dayLabel)}</strong>
      </div>
      <div class="work-summary-metric">
        <span class="work-summary-metric-label">총 근무 시간</span>
        <strong class="work-summary-metric-value">${escapeHtml(summary.durationLabel)}</strong>
      </div>
    </div>
    ${paySection}
    ${sessionsHead}
    ${sessionRows}
  `;
}

async function openWorkSummaryModal() {
  refreshIndexDomRefs();
  resetWorkSummaryPayState();
  openModal(IX.workSummaryModal);

  const ctx = getWorkSummaryContext();
  if (ctx?.uid) {
    workSummaryPayLoadState = "loading";
  }

  renderWorkSummaryModal();

  if (!ctx?.uid) return;

  const [logs, profile] = await Promise.all([
    withTimeout(loadAttendanceLogsForUid(ctx.uid), 8000),
    loadPayProfile(ctx.uid)
  ]);

  if (Array.isArray(logs)) {
    mergeAttendanceLogs(logs);
  }

  workSummaryPayProfile = profile || defaultPayProfile(ctx.uid);
  workSummaryPayLoadState = "ready";

  if (IX.workSummaryModal?.classList.contains("show")) {
    renderWorkSummaryModal();
  }
}

function closeWorkSummaryModal() {
  IX.workSummaryTarget = null;
  resetWorkSummaryPayState();
  closeModal(IX.workSummaryModal);
}

async function handleWorkSummaryPaySave() {
  const ctx = getWorkSummaryContext();
  const body = IX.workSummaryBody;
  if (!ctx?.uid || !body || !canEditWorkSummaryPay()) return;

  const profile = readPayProfileFromDom(body, ctx.uid);
  workSummaryPaySaveState = "saving";
  renderWorkSummaryModal();

  try {
    const ok = await savePayProfile(ctx.uid, profile);
    if (!ok) throw new Error("save failed");
    workSummaryPayProfile = profile;
    workSummaryPaySaveState = "saved";
  } catch (err) {
    console.warn("handleWorkSummaryPaySave:", err?.code || err);
    workSummaryPaySaveState = "idle";
    alert("인건비 저장에 실패했습니다.");
  }

  if (IX.workSummaryModal?.classList.contains("show")) {
    renderWorkSummaryModal();
    if (workSummaryPaySaveState === "saved") {
      setTimeout(() => {
        if (IX.workSummaryModal?.classList.contains("show") && workSummaryPaySaveState === "saved") {
          workSummaryPaySaveState = "idle";
          renderWorkSummaryModal();
        }
      }, 1200);
    }
  }
}

function handleWorkSummaryPayExtraAdd() {
  const body = IX.workSummaryBody;
  if (!body || !canEditWorkSummaryPay()) return;

  const list = body.querySelector("[data-pay-extras-list]");
  if (!list) return;

  list.querySelector(".work-summary-pay-extras-empty")?.remove();
  list.insertAdjacentHTML("beforeend", renderPayExtraRow({}, true));
  updateWorkSummaryPayBreakdown(body, getWorkSummarySessionsForPay());
}

function handleWorkSummaryPayExtraRemove(btn) {
  const body = IX.workSummaryBody;
  const row = btn?.closest("[data-pay-extra-row]");
  if (!body || !row) return;

  row.remove();

  updateWorkSummaryPayBreakdown(body, getWorkSummarySessionsForPay());
}

function handleWorkSummaryPayInput(e) {
  const body = IX.workSummaryBody;
  if (!body || !canEditWorkSummaryPay()) return;

  const target = e.target;
  if (!(target instanceof HTMLElement)) return;

  if (
    target.matches("[data-pay-hourly], [data-pay-daily], [data-extra-label], [data-extra-amount]") ||
    target.matches('[name="workSummaryPayMode"]')
  ) {
    updateWorkSummaryPayBreakdown(body, getWorkSummarySessionsForPay());
  }
}

async function handleWorkSummaryModalClick(e) {
  if (e.target === IX.workSummaryModal) {
    closeWorkSummaryModal();
    return;
  }

  const saveBtn = e.target.closest("[data-pay-save]");
  if (saveBtn) {
    void handleWorkSummaryPaySave();
    return;
  }

  const addBtn = e.target.closest("[data-pay-extra-add]");
  if (addBtn) {
    handleWorkSummaryPayExtraAdd();
    return;
  }

  const removeBtn = e.target.closest("[data-extra-remove]");
  if (removeBtn) {
    handleWorkSummaryPayExtraRemove(removeBtn);
    return;
  }

  const deleteBtn = e.target.closest("[data-session-delete]");
  if (deleteBtn) {
    const row = deleteBtn.closest("[data-session-key]");
    void handleWorkSummarySessionDelete(row);
    return;
  }

  const addSessionBtn = e.target.closest("[data-session-add]");
  if (addSessionBtn) {
    void handleWorkSummarySessionAdd();
    return;
  }

  void handleWorkSummarySessionPickerClick(e);
}

export function setupWorkSummaryEvents() {
  refreshIndexDomRefs();
  if (IX.workSummaryEventsBound) return;
  if (!IX.workSummaryModal) return;

  IX.workSummaryEventsBound = true;

  IX.closeWorkSummaryBtn?.addEventListener("click", closeWorkSummaryModal);
  IX.workSummaryModal?.addEventListener("click", (e) => {
    void handleWorkSummaryModalClick(e);
  });
  IX.workSummaryModal?.addEventListener("input", handleWorkSummaryPayInput);
  IX.workSummaryModal?.addEventListener("change", handleWorkSummaryPayInput);
}

export function handleShowWorkSummaryClick() {
  IX.workSummaryTarget = null;
  void openWorkSummaryModal();
}

export async function openAdminWorkSummaryModal(uid, nickname = "") {
  IX.workSummaryTarget = {
    uid: String(uid || "").trim(),
    nickname: String(nickname || "").trim()
  };
  await openWorkSummaryModal();
}
