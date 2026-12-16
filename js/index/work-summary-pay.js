/** 딜러 근무 합계 창 — 급여(시급·추가 항목) 칸 그리기·입력값 읽기·합계 다시 계산 (dealer-attendance-work-summary-ui.js 에서 분리) */
import { escapeHtml } from "../shared/dom-utils.js";
import { defaultPayProfile } from "./dealer-pay-profile.js";
import { buildPayBreakdown, wonLabel } from "./dealer-attendance-pay-calc.js";
import { getWorkSummaryContext } from "./work-summary-data.js";
import { renderPayBreakdownHtml, renderPayExtraRow } from "./work-summary-render.js";
import {
  workSummaryPayProfile,
  workSummaryPayLoadState,
  workSummaryPaySaveState
} from "./dealer-attendance-work-summary-ui.js";

export function readPayProfileFromDom(body, uid = "") {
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

export function renderWorkSummaryPaySection(profile, breakdown, canEdit) {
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

export function updateWorkSummaryPayBreakdown(body, sessions = []) {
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
