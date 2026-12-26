/** 인건비 표 엑셀 내보내기 — 금액·근무 시간 두 시트 (dealer-payroll-table.js 에서 분리) */
import { getTournamentId } from "./core-utils.js";
import {
  dayLabelFor,
  payForDay,
  msForDay,
  workDayCount,
  totalWorkMs,
  hoursDecimal,
  filterAndSortRows
} from "./payroll-data.js";
import { buildTimelineSheetForDay, timelineSheetName } from "./payroll-timeline-sheet.js";

const XLSX_CDN_URL = "https://cdn.sheetjs.com/xlsx-0.20.3/package/xlsx.mjs";

/** 정산일 키(YYYY-MM-DD)를 엑셀 친화적인 파일명 조각으로 */
function todayStamp() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}${m}${day}`;
}

function buildPaySheetAoa(rows, payrollDayKeys, payrollRows) {
  const header = [
    "이름",
    ...payrollDayKeys.map((k) => dayLabelFor(payrollRows, k)),
    "부가비용",
    "근무비 TOTAL",
    "최종지급액"
  ];

  const body = rows.map((r) => [
    r.name,
    ...payrollDayKeys.map((k) => payForDay(r, k)),
    r.breakdown.extrasTotal,
    r.breakdown.workTotal,
    r.breakdown.grandTotal
  ]);

  const totalsByDay = payrollDayKeys.map((k) => rows.reduce((a, r) => a + payForDay(r, k), 0));
  const totalExtras = rows.reduce((a, r) => a + r.breakdown.extrasTotal, 0);
  const totalWork = rows.reduce((a, r) => a + r.breakdown.workTotal, 0);
  const totalGrand = rows.reduce((a, r) => a + r.breakdown.grandTotal, 0);
  body.push(["합계", ...totalsByDay, totalExtras, totalWork, totalGrand]);

  return [header, ...body];
}

function buildHoursSheetAoa(rows, payrollDayKeys, payrollRows) {
  const header = [
    "이름",
    ...payrollDayKeys.map((k) => `${dayLabelFor(payrollRows, k)} (시간)`),
    "근무 일수",
    "총 근무(시간)"
  ];

  const body = rows.map((r) => [
    r.name,
    ...payrollDayKeys.map((k) => {
      const ms = msForDay(r, k);
      return ms > 0 ? hoursDecimal(ms) : "";
    }),
    workDayCount(r) || "",
    hoursDecimal(totalWorkMs(r)) || ""
  ]);

  const totalsByDayMs = payrollDayKeys.map((k) => rows.reduce((a, r) => a + msForDay(r, k), 0));
  const totalDays = rows.reduce((a, r) => a + workDayCount(r), 0);
  const totalMs = rows.reduce((a, r) => a + totalWorkMs(r), 0);
  body.push([
    "합계",
    ...totalsByDayMs.map((ms) => (ms > 0 ? hoursDecimal(ms) : "")),
    totalDays || "",
    hoursDecimal(totalMs) || ""
  ]);

  return [header, ...body];
}

let xlsxModulePromise = null;

function resolveXlsxModule(mod = {}) {
  if (mod?.utils && typeof mod.writeFile === "function") return mod;
  if (mod?.default?.utils && typeof mod.default.writeFile === "function") return mod.default;
  throw new Error("XLSX module unavailable");
}

function loadXlsxModule() {
  if (!xlsxModulePromise) {
    xlsxModulePromise = import(/* @vite-ignore */ XLSX_CDN_URL)
      .then(resolveXlsxModule)
      .catch((err) => {
        xlsxModulePromise = null;
        throw err;
      });
  }
  return xlsxModulePromise;
}

export async function exportPayrollExcel(payrollRows, payrollDayKeys, keyword = "") {
  const rows = filterAndSortRows(payrollRows, keyword);
  if (!rows.length) return false;

  const XLSX = await loadXlsxModule();

  const payAoa = buildPaySheetAoa(rows, payrollDayKeys, payrollRows);
  const hoursAoa = buildHoursSheetAoa(rows, payrollDayKeys, payrollRows);

  const wsPay = XLSX.utils.aoa_to_sheet(payAoa);
  wsPay["!cols"] = payAoa[0].map((_, i) => ({ wch: i === 0 ? 12 : 13 }));

  const wsHours = XLSX.utils.aoa_to_sheet(hoursAoa);
  wsHours["!cols"] = hoursAoa[0].map((_, i) => ({ wch: i === 0 ? 12 : 13 }));

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, wsPay, "인건비");
  XLSX.utils.book_append_sheet(wb, wsHours, "근무시간");

  // 날짜별 근무 시간표 — 출근~퇴근을 15분 칸 막대(█)로
  const now = Date.now();
  for (const key of payrollDayKeys) {
    const sheet = buildTimelineSheetForDay(rows, key, now);
    if (!sheet) continue;
    const ws = XLSX.utils.aoa_to_sheet(sheet.aoa);
    ws["!cols"] = sheet.cols;
    ws["!merges"] = sheet.merges;
    XLSX.utils.book_append_sheet(wb, ws, timelineSheetName(key));
  }

  const tournamentId = getTournamentId() || "tournament";
  XLSX.writeFile(wb, `한핏_인건비_${tournamentId}_${todayStamp()}.xlsx`);
  return true;
}
