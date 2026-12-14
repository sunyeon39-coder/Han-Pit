/** 근무 요약 — 인건비 계산표·추가 항목 줄·근무 기록 줄 HTML 그리기 — dealer-attendance-work-summary-ui.js 에서 분리 */
import { escapeHtml } from "../shared/dom-utils.js";
import { formatDatetimeKorean } from "./dealer-attendance-format.js";
import { formatWorkSessionDuration } from "./dealer-attendance-work-summary.js";
import { wonLabel } from "./dealer-attendance-pay-calc.js";

export function renderPayBreakdownHtml(breakdown, profile = {}) {
  const dayRows =
    breakdown.days.length > 0
      ? breakdown.days
          .map(
            (day) => `
        <tr>
          <td>${escapeHtml(day.label)}</td>
          <td>${escapeHtml(wonLabel(day.pay))}</td>
        </tr>`
          )
          .join("")
      : `<tr><td colspan="2" class="work-summary-pay-breakdown-empty">정산 근무일 없음</td></tr>`;

  const extras = Array.isArray(profile.extras) ? profile.extras : [];
  const extrasRows = extras
    .filter((item) => item.label || item.amount > 0)
    .map(
      (item) => `
      <tr>
        <td>${escapeHtml(item.label || "부가")}</td>
        <td>${escapeHtml(wonLabel(item.amount))}</td>
      </tr>`
    )
    .join("");

  return `
    <table class="work-summary-pay-breakdown-table">
      <thead>
        <tr>
          <th>정산일</th>
          <th>근무비</th>
        </tr>
      </thead>
      <tbody>${dayRows}</tbody>
    </table>
    ${
      extrasRows
        ? `
      <table class="work-summary-pay-breakdown-table">
        <thead>
          <tr>
            <th>부가비용</th>
            <th>금액</th>
          </tr>
        </thead>
        <tbody>${extrasRows}</tbody>
      </table>`
        : ""
    }
    <div class="work-summary-pay-totals">
      ${
        breakdown.withholdingTotal > 0
          ? `
      <div class="work-summary-pay-total-row">
        <span>근무비 TOTAL (세전)</span>
        <strong>${escapeHtml(wonLabel(breakdown.grossWorkTotal))}</strong>
      </div>
      <div class="work-summary-pay-total-row is-deduction">
        <span>원천징수 3.3%</span>
        <strong>-${escapeHtml(wonLabel(breakdown.withholdingTotal))}</strong>
      </div>`
          : ""
      }
      <div class="work-summary-pay-total-row">
        <span>근무비 TOTAL</span>
        <strong>${escapeHtml(wonLabel(breakdown.workTotal))}</strong>
      </div>
      ${
        breakdown.extrasTotal > 0
          ? `
      <div class="work-summary-pay-total-row">
        <span>부가비용</span>
        <strong>${escapeHtml(wonLabel(breakdown.extrasTotal))}</strong>
      </div>`
          : ""
      }
      <div class="work-summary-pay-total-row is-grand">
        <span>최종지급액</span>
        <strong>${escapeHtml(wonLabel(breakdown.grandTotal))}</strong>
      </div>
    </div>
  `;
}

export function renderPayExtraRow(extra = {}, canEdit = false) {
  const label = escapeHtml(String(extra.label || ""));
  const amount = Math.max(0, Number(extra.amount || 0) || 0);
  if (!canEdit) {
    return `
      <li class="work-summary-pay-extra-row is-readonly">
        <span>${label || "부가"}</span>
        <strong>${escapeHtml(wonLabel(amount))}</strong>
      </li>`;
  }

  return `
    <li class="work-summary-pay-extra-row" data-pay-extra-row>
      <input type="text" data-extra-label placeholder="항목명" value="${label}" />
      <input type="number" data-extra-amount min="0" step="1000" placeholder="금액" value="${amount || ""}" />
      <button type="button" class="mini-btn" data-extra-remove>삭제</button>
    </li>`;
}

export function syncWorkSummaryModalTitle(ctx) {
  const titleEl = document.getElementById("workSummaryModalTitle");
  if (!titleEl) return;
  if (ctx?.isAdminTarget) {
    const name = ctx.nickname || "직원";
    titleEl.textContent = `${name}님 근무 합계`;
    return;
  }
  titleEl.textContent = "대회 근무 합계";
}

function renderWorkSummaryTimeChip(field, label, valueLabel, editable) {
  if (editable) {
    return `<button
        type="button"
        class="work-summary-time-chip work-summary-time-chip--editable"
        data-session-picker="${field}"
        title="탭하여 ${escapeHtml(label)} 시각 수정"
      >
        <span class="work-summary-time-chip-label">${escapeHtml(label)}</span>
        <span class="work-summary-time-chip-value">${valueLabel}</span>
      </button>`;
  }

  return `<div class="work-summary-time-chip">
      <span class="work-summary-time-chip-label">${escapeHtml(label)}</span>
      <span class="work-summary-time-chip-value">${valueLabel}</span>
    </div>`;
}

export function renderWorkSummarySessionRow(session, canEditSessions = false, canDeleteSession = false) {
  const sessionKey = escapeHtml(String(session.sessionKey || ""));
  const startLabel = escapeHtml(formatDatetimeKorean(session.startMs));
  const endLabel = escapeHtml(formatDatetimeKorean(session.endMs));
  const durationLabel = escapeHtml(formatWorkSessionDuration(session));
  const open = session.open ? "1" : "0";

  const endControl = session.open
    ? `<span class="work-summary-session-open-label">진행 중</span>`
    : renderWorkSummaryTimeChip("end", "종료", endLabel, canEditSessions);

  const deleteBtn =
    canDeleteSession && !session.open
      ? `<button type="button" class="mini-btn work-summary-session-delete" data-session-delete title="이 근무 구간 삭제">삭제</button>`
      : "";

  return `
    <li
      class="work-summary-session ${session.open ? "is-open" : ""}"
      data-session-key="${sessionKey}"
      data-prev-start="${Number(session.startMs || 0)}"
      data-prev-end="${Number(session.endMs || 0)}"
      data-open="${open}"
    >
      <div class="work-summary-session-edit">
        ${renderWorkSummaryTimeChip("start", "시작", startLabel, canEditSessions)}
        <span class="work-summary-time-sep">~</span>
        ${endControl}
        ${session.open ? `<span class="work-summary-open-badge">근무 중</span>` : ""}
      </div>
      <div class="work-summary-session-footer">
        <span class="work-summary-session-dur">${durationLabel}</span>
        ${deleteBtn}
      </div>
    </li>
  `;
}
