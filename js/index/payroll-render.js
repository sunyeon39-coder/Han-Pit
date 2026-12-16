/** 인건비 표 그리기 — 금액 표·근무 시간 표 HTML (dealer-payroll-table.js 에서 분리) */
import { escapeHtml } from "../shared/dom-utils.js";
import { wonLabel } from "./dealer-attendance-pay-calc.js";
import {
  dayLabelFor,
  payForDay,
  msForDay,
  workDayCount,
  totalWorkMs,
  hoursLabel,
  filterAndSortRows
} from "./payroll-data.js";

export const PAYROLL_VIEW_PAY = "pay";

export const PAYROLL_VIEW_HOURS = "hours";

export function renderPayrollTableHtml({
  bodyEl,
  searchEl,
  payrollRows,
  payrollDayKeys,
  payrollLoading,
  viewMode = PAYROLL_VIEW_PAY
}) {
  if (!bodyEl) return;

  if (payrollLoading) {
    bodyEl.innerHTML = `<p class="payroll-table-empty">불러오는 중…</p>`;
    return;
  }

  const rows = filterAndSortRows(payrollRows, searchEl?.value || "");

  if (!rows.length) {
    bodyEl.innerHTML = `<p class="payroll-table-empty">표시할 딜러가 없습니다.</p>`;
    return;
  }

  if (viewMode === PAYROLL_VIEW_HOURS) {
    bodyEl.innerHTML = renderHoursTableInner(rows, payrollRows, payrollDayKeys);
    return;
  }

  bodyEl.innerHTML = renderPayTableInner(rows, payrollRows, payrollDayKeys);
}

function renderPayTableInner(rows, payrollRows, dayKeys) {
  const headCells = dayKeys
    .map((k) => `<th>${escapeHtml(dayLabelFor(payrollRows, k))}</th>`)
    .join("");

  const bodyRows = rows
    .map((r) => {
      const dayCells = dayKeys
        .map((k) => {
          const pay = payForDay(r, k);
          return `<td class="${pay ? "" : "is-zero"}">${pay ? wonLabel(pay) : "-"}</td>`;
        })
        .join("");
      return `
      <tr>
        <td class="payroll-table-name">${escapeHtml(r.name)}</td>
        ${dayCells}
        <td>${r.breakdown.extrasTotal ? wonLabel(r.breakdown.extrasTotal) : "-"}</td>
        <td>${wonLabel(r.breakdown.workTotal)}</td>
        <td class="payroll-table-grand">${wonLabel(r.breakdown.grandTotal)}</td>
      </tr>`;
    })
    .join("");

  const totalsByDay = dayKeys.map((k) => rows.reduce((a, r) => a + payForDay(r, k), 0));
  const totalExtras = rows.reduce((a, r) => a + r.breakdown.extrasTotal, 0);
  const totalWork = rows.reduce((a, r) => a + r.breakdown.workTotal, 0);
  const totalGrand = rows.reduce((a, r) => a + r.breakdown.grandTotal, 0);

  const totalsRow = `
    <tr class="payroll-table-totals">
      <td>합계</td>
      ${totalsByDay.map((v) => `<td>${v ? wonLabel(v) : "-"}</td>`).join("")}
      <td>${totalExtras ? wonLabel(totalExtras) : "-"}</td>
      <td>${wonLabel(totalWork)}</td>
      <td class="payroll-table-grand">${wonLabel(totalGrand)}</td>
    </tr>`;

  return `
    <div class="payroll-table-wrap">
      <table class="payroll-table">
        <thead>
          <tr>
            <th class="payroll-table-name">이름</th>
            ${headCells}
            <th>부가비용</th>
            <th>근무비 TOTAL</th>
            <th>최종지급액</th>
          </tr>
        </thead>
        <tbody>
          ${bodyRows}
          ${totalsRow}
        </tbody>
      </table>
    </div>
  `;
}

function renderHoursTableInner(rows, payrollRows, dayKeys) {
  const headCells = dayKeys
    .map((k) => `<th>${escapeHtml(dayLabelFor(payrollRows, k))}</th>`)
    .join("");

  const bodyRows = rows
    .map((r) => {
      const dayCells = dayKeys
        .map((k) => {
          const ms = msForDay(r, k);
          return `<td class="${ms ? "" : "is-zero"}">${escapeHtml(hoursLabel(ms))}</td>`;
        })
        .join("");
      return `
      <tr>
        <td class="payroll-table-name">${escapeHtml(r.name)}</td>
        ${dayCells}
        <td>${workDayCount(r) ? `${workDayCount(r)}일` : "-"}</td>
        <td class="payroll-table-grand">${escapeHtml(hoursLabel(totalWorkMs(r)))}</td>
      </tr>`;
    })
    .join("");

  const totalsByDayMs = dayKeys.map((k) => rows.reduce((a, r) => a + msForDay(r, k), 0));
  const totalDays = rows.reduce((a, r) => a + workDayCount(r), 0);
  const totalMs = rows.reduce((a, r) => a + totalWorkMs(r), 0);

  const totalsRow = `
    <tr class="payroll-table-totals">
      <td>합계</td>
      ${totalsByDayMs.map((ms) => `<td>${ms ? escapeHtml(hoursLabel(ms)) : "-"}</td>`).join("")}
      <td>${totalDays ? `${totalDays}일` : "-"}</td>
      <td class="payroll-table-grand">${escapeHtml(hoursLabel(totalMs))}</td>
    </tr>`;

  return `
    <div class="payroll-table-wrap">
      <table class="payroll-table payroll-table--hours">
        <thead>
          <tr>
            <th class="payroll-table-name">이름</th>
            ${headCells}
            <th>근무 일수</th>
            <th>총 근무 시간</th>
          </tr>
        </thead>
        <tbody>
          ${bodyRows}
          ${totalsRow}
        </tbody>
      </table>
    </div>
  `;
}
