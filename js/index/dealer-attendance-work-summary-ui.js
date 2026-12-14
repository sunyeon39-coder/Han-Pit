
import { escapeHtml, openModal, closeModal } from "../shared/dom-utils.js";
import { openDatetimeScrollPicker } from "../shared/datetime-scroll-picker.js";
import { IX, refreshIndexDomRefs } from "./state.js";
import { formatDatetimeKorean, getNowMs } from "./dealer-attendance-format.js";
import {
  addUserWorkSession,
  adjustMyWorkSession,
  adjustUserWorkSession,
  deleteUserWorkSession
} from "./dealer-attendance-adjust-session.js";
import { loadDealerAttendanceOnce } from "./dealer-attendance-load-once.js";
import { scheduleRenderDealerOps } from "./dealer-attendance-render.js";
import { computeMyTournamentWorkSummary } from "./dealer-attendance-work-summary.js";
import {
  defaultPayProfile,
  loadPayProfile,
  savePayProfile
} from "./dealer-pay-profile.js";
import { buildPayBreakdown, wonLabel } from "./dealer-attendance-pay-calc.js";
import {
  LOG_RETENTION_MS,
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
import {
  renderPayBreakdownHtml,
  renderPayExtraRow,
  renderWorkSummarySessionRow,
  syncWorkSummaryModalTitle
} from "./work-summary-render.js";

let workSummaryPayProfile = null;
let workSummaryPayLoadState = "idle";
let workSummaryPaySaveState = "idle";

function resetWorkSummaryPayState() {
  workSummaryPayProfile = null;
  workSummaryPayLoadState = "idle";
  workSummaryPaySaveState = "idle";
}

function readPayProfileFromDom(body, uid = "") {
  const paySection = body?.querySelector("[data-work-summary-pay]");
  if (!paySection) return workSummaryPayProfile || defaultPayProfile(uid);

  const payMode =
    paySection.querySelector('[name="workSummaryPayMode"]:checked')?.value === "daily"
      ? "daily"
      : "hourly";
  const hourlyRate = Math.max(
    0,
    Number(paySection.querySelector("[data-pay-hourly]")?.value || 0) || 0
  );
  const dailyRate = Math.max(
    0,
    Number(paySection.querySelector("[data-pay-daily]")?.value || 0) || 0
  );
  const extras = [...paySection.querySelectorAll("[data-pay-extra-row]")]
    .map((row) => ({
      label: String(row.querySelector("[data-extra-label]")?.value || "").trim(),
      amount: Math.max(0, Number(row.querySelector("[data-extra-amount]")?.value || 0) || 0)
    }))
    .filter((item) => item.label || item.amount > 0);

  return {
    uid: String(uid || workSummaryPayProfile?.uid || "").trim(),
    payMode,
    hourlyRate,
    dailyRate,
    extras
  };
}

function renderWorkSummaryPaySection(profile, breakdown, canEdit) {
  if (workSummaryPayLoadState === "loading") {
    return `
      <section class="work-summary-pay">
        <p class="work-summary-pay-loading">인건비 설정 불러오는 중…</p>
      </section>`;
  }

  const payMode = profile?.payMode === "daily" ? "daily" : "hourly";
  const hourlyRate = Math.max(0, Number(profile?.hourlyRate || 0) || 0);
  const dailyRate = Math.max(0, Number(profile?.dailyRate || 0) || 0);
  const extras = Array.isArray(profile?.extras) ? profile.extras : [];
  const saveLabel =
    workSummaryPaySaveState === "saving"
      ? "저장 중…"
      : workSummaryPaySaveState === "saved"
        ? "저장됨"
        : "저장";

  const settingsHtml = canEdit
    ? `
      <div class="work-summary-pay-mode">
        <label class="work-summary-pay-mode-option">
          <input type="radio" name="workSummaryPayMode" value="hourly" ${payMode === "hourly" ? "checked" : ""} />
          시급
        </label>
        <label class="work-summary-pay-mode-option">
          <input type="radio" name="workSummaryPayMode" value="daily" ${payMode === "daily" ? "checked" : ""} />
          일급
        </label>
      </div>
      <div class="work-summary-pay-rates">
        <label class="work-summary-pay-rate ${payMode === "hourly" ? "is-active" : ""}">
          <span>시급(원)</span>
          <input type="number" data-pay-hourly min="0" step="1000" value="${hourlyRate || ""}" />
        </label>
        <label class="work-summary-pay-rate ${payMode === "daily" ? "is-active" : ""}">
          <span>일급(원)</span>
          <input type="number" data-pay-daily min="0" step="1000" value="${dailyRate || ""}" />
        </label>
      </div>
      <div class="work-summary-pay-extras">
        <div class="work-summary-pay-extras-head">
          <span>부가비용</span>
          <button type="button" class="mini-btn" data-pay-extra-add>+ 추가</button>
        </div>
        <ul class="work-summary-pay-extras-list" data-pay-extras-list>
          ${extras.map((item) => renderPayExtraRow(item, true)).join("")}
        </ul>
      </div>`
    : `
      <div class="work-summary-pay-readonly">
        <p class="work-summary-pay-readonly-line">
          <span>정산 방식</span>
          <strong>${payMode === "daily" ? "일급" : "시급"}</strong>
        </p>
        <p class="work-summary-pay-readonly-line">
          <span>${payMode === "daily" ? "일급" : "시급"}</span>
          <strong>${escapeHtml(wonLabel(payMode === "daily" ? dailyRate : hourlyRate))}</strong>
        </p>
        ${
          extras.length
            ? `
        <ul class="work-summary-pay-extras-list is-readonly">
          ${extras.map((item) => renderPayExtraRow(item, false)).join("")}
        </ul>`
            : ""
        }
      </div>`;

  return `
    <section class="work-summary-pay" data-work-summary-pay>
      <div class="work-summary-pay-head">
        <h3>인건비</h3>
        ${
          canEdit
            ? `<button type="button" class="mini-btn primary" data-pay-save ${workSummaryPaySaveState === "saving" ? "disabled" : ""}>${escapeHtml(saveLabel)}</button>`
            : ""
        }
      </div>
      ${settingsHtml}
      <div class="work-summary-pay-breakdown" data-pay-breakdown>
        ${renderPayBreakdownHtml(breakdown, profile)}
      </div>
    </section>`;
}

function updateWorkSummaryPayBreakdown(body, sessions = []) {
  if (!body) return;
  const ctx = getWorkSummaryContext();
  const profile = readPayProfileFromDom(body, ctx?.uid);
  const breakdown = buildPayBreakdown(sessions, profile);
  const breakdownEl = body.querySelector("[data-pay-breakdown]");
  if (breakdownEl) {
    breakdownEl.innerHTML = renderPayBreakdownHtml(breakdown, profile);
  }

  const payMode = profile.payMode === "daily" ? "daily" : "hourly";
  body.querySelectorAll(".work-summary-pay-rate").forEach((el) => {
    const isHourlyRate = Boolean(el.querySelector("[data-pay-hourly]"));
    el.classList.toggle("is-active", payMode === "hourly" ? isHourlyRate : !isHourlyRate);
  });
}

function renderWorkSummaryModal() {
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

async function applyWorkSummarySessionTime(row, field, pickedMs) {
  // 아래 가드들은 예전엔 그냥 조용히 return 해서, 실패해도 사용자 눈에는 "확인을 눌러도
  // 아무 반응이 없다"로만 보였다. 원인을 바로 알 수 있도록 실패 사유를 alert 로 보여준다.
  if (!canEditWorkSummarySessions()) {
    alert("근무 시간을 수정할 권한이 없습니다. 새로고침 후 다시 시도해 주세요.");
    return;
  }
  if (!row || !Number.isFinite(pickedMs) || pickedMs <= 0) {
    alert("선택한 시각을 읽지 못했습니다. 다시 시도해 주세요.");
    return;
  }

  const ctx = getWorkSummaryContext();
  if (!ctx?.uid) {
    alert("사용자 정보를 확인하지 못했습니다. 창을 닫고 다시 열어 주세요.");
    return;
  }

  const isOpen = row.dataset.open === "1";
  const previousStartMs = Number(row.dataset.prevStart || 0);
  const previousEndMs = Number(row.dataset.prevEnd || 0);
  const newStartMs = field === "start" ? pickedMs : previousStartMs;
  const newEndMs = field === "end" ? pickedMs : previousEndMs;

  const sessionArgs = {
    sessionKey: row.dataset.sessionKey || "",
    previousStartMs,
    previousEndMs,
    newStartMs,
    newEndMs,
    isOpen
  };

  const previousMs = field === "start" ? previousStartMs : previousEndMs;

  try {
    const result = ctx.isAdminTarget
      ? await adjustUserWorkSession({
          targetUid: ctx.uid,
          targetNickname: ctx.nickname,
          ...sessionArgs
        })
      : await adjustMyWorkSession(sessionArgs);

    if (!result?.ok) {
      // adjust*WorkSession 내부에서 이미 alert 를 띄운 실패(권한 없음/유효성 검증 등)와
      // canAdjustAttendanceTimes() 처럼 조용히 fail() 만 반환하는 경우를 구분해 보여준다.
      alert("근무 시간 수정에 실패했습니다. (권한 확인 또는 잠시 후 다시 시도)");
      return;
    }

    if (!result.log && pickedMs !== previousMs) {
      alert("선택한 시간이 반영되지 않았습니다. 다시 시도해 주세요.");
      return;
    }

    if (result.log) {
      mergeAttendanceLogs([result.log]);
    }

    if (result.attendancePatched) {
      await loadDealerAttendanceOnce();
      scheduleRenderDealerOps();
    }

    const logs = await withTimeout(loadAttendanceLogsForUid(ctx.uid), 8000);
    if (Array.isArray(logs)) {
      mergeAttendanceLogs(logs);
    } else {
      console.warn("applyWorkSummarySessionTime: 로그 재조회 실패/타임아웃 — 방금 반영한 로그만 반영된 상태일 수 있습니다.");
    }

    if (IX.workSummaryModal?.classList.contains("show")) {
      renderWorkSummaryModal();
    }
  } catch (err) {
    // 이전에는 여기서 예외가 나면 아무 알림 없이 그냥 실패했다 — 콘솔에만 남고
    // 사용자에게는 "확인을 눌러도 반응이 없는" 것처럼 보였다.
    console.error("applyWorkSummarySessionTime error:", err);
    alert("근무 시간 수정 중 오류가 발생했습니다. 콘솔 로그를 확인해 주세요.");
  }
}

async function handleWorkSummarySessionPickerClick(e) {
  if (!canEditWorkSummarySessions()) return;

  const btn = e.target.closest("[data-session-picker]");
  if (!btn) return;

  const row = btn.closest("[data-session-key]");
  if (!row) return;

  const field = String(btn.getAttribute("data-session-picker") || "").trim();
  if (field !== "start" && field !== "end") return;

  const previousStartMs = Number(row.dataset.prevStart || 0);
  const previousEndMs = Number(row.dataset.prevEnd || 0);
  const now = getNowMs();
  const minMs = now - LOG_RETENTION_MS;
  const initialMs =
    field === "start"
      ? previousStartMs > 0
        ? previousStartMs
        : now
      : previousEndMs > 0
        ? previousEndMs
        : now;

  const pickedMs = await openDatetimeScrollPicker({
    initialMs,
    minMs,
    maxMs: now,
    title: field === "start" ? "시작 시각" : "종료 시각"
  });

  if (pickedMs == null) return;
  await applyWorkSummarySessionTime(row, field, pickedMs);
}

async function handleWorkSummarySessionDelete(row) {
  if (!canEditWorkSummarySessions()) return;
  if (!row) return;

  const ctx = getWorkSummaryContext();
  if (!ctx?.uid) return;

  const sessions = getWorkSummarySessionsForPay();
  if (sessions.length < 2) return;

  const isOpen = row.dataset.open === "1";
  if (isOpen) {
    alert("진행 중인 근무 구간은 삭제할 수 없습니다.");
    return;
  }

  const previousStartMs = Number(row.dataset.prevStart || 0);
  const previousEndMs = Number(row.dataset.prevEnd || 0);
  if (!previousStartMs || !previousEndMs) return;

  const startLabel = formatDatetimeKorean(previousStartMs);
  const endLabel = formatDatetimeKorean(previousEndMs);
  if (
    !confirm(
      `${startLabel} ~ ${endLabel}\n\n이 근무 구간을 삭제할까요?\n(운영 로그에 기록되며 집계에서 제외됩니다.)`
    )
  ) {
    return;
  }

  const result = await deleteUserWorkSession({
    targetUid: ctx.uid,
    targetNickname: ctx.nickname,
    sessionKey: row.dataset.sessionKey || "",
    previousStartMs,
    previousEndMs,
    isOpen
  });

  if (!result?.ok) {
    alert("근무 구간 삭제에 실패했습니다.");
    return;
  }

  if (result.log) {
    mergeAttendanceLogs([result.log]);
  }

  const logs = await withTimeout(loadAttendanceLogsForUid(ctx.uid), 8000);
  if (Array.isArray(logs)) {
    mergeAttendanceLogs(logs);
  }

  if (IX.workSummaryModal?.classList.contains("show")) {
    renderWorkSummaryModal();
  }
}

/**
 * 관리자 전용 — 퇴근을 안 누르고 다음 운영일로 넘어가는 등의 이유로 근무합계에
 * 반영되지 못한 날짜를 시작~종료 시각을 직접 골라 근무 구간으로 보충한다.
 */
async function handleWorkSummarySessionAdd() {
  if (!canEditWorkSummarySessions()) return;

  const ctx = getWorkSummaryContext();
  if (!ctx?.uid) {
    alert("사용자 정보를 확인하지 못했습니다. 창을 닫고 다시 열어 주세요.");
    return;
  }

  const now = getNowMs();
  const minMs = now - LOG_RETENTION_MS;

  const startMs = await openDatetimeScrollPicker({
    initialMs: now,
    minMs,
    maxMs: now,
    title: "추가할 근무 시작 시각"
  });
  if (startMs == null) return;

  const endMs = await openDatetimeScrollPicker({
    initialMs: now,
    minMs: startMs,
    maxMs: now,
    title: "추가할 근무 종료 시각"
  });
  if (endMs == null) return;

  if (!(endMs > startMs)) {
    alert("종료 시각은 시작 시각보다 이후여야 합니다.");
    return;
  }

  try {
    const result = await addUserWorkSession({
      targetUid: ctx.uid,
      targetNickname: ctx.nickname,
      startMs,
      endMs
    });

    if (!result?.ok) {
      alert("근무 구간 추가에 실패했습니다. (권한 확인 또는 잠시 후 다시 시도)");
      return;
    }

    if (result.log) {
      mergeAttendanceLogs([result.log]);
    }

    const logs = await withTimeout(loadAttendanceLogsForUid(ctx.uid), 8000);
    if (Array.isArray(logs)) {
      mergeAttendanceLogs(logs);
    }

    if (IX.workSummaryModal?.classList.contains("show")) {
      renderWorkSummaryModal();
    }
  } catch (err) {
    console.error("handleWorkSummarySessionAdd error:", err);
    alert("근무 구간 추가 중 오류가 발생했습니다. 콘솔 로그를 확인해 주세요.");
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
