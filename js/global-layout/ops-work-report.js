/** 오늘 근무 리포트 내보내기 (엑셀, 안 되면 CSV) */
import { showToast } from "../shared/toast.js";
import { MIN, fmtShort } from "./ops-insights-format.js";
import { computeWorkSummary, refreshArchivedSeats } from "./ops-work-summary.js";

/* ---------------- 리포트 내보내기 (엑셀) ---------------- */

const XLSX_CDN = "https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js";
let xlsxPromise = null;

function loadXlsx() {
  if (window.XLSX) return Promise.resolve(window.XLSX);
  if (!xlsxPromise) {
    xlsxPromise = new Promise((resolve, reject) => {
      const el = document.createElement("script");
      el.src = XLSX_CDN;
      el.async = true;
      el.onload = () => (window.XLSX ? resolve(window.XLSX) : reject(new Error("XLSX missing")));
      el.onerror = () => {
        xlsxPromise = null;
        reject(new Error("XLSX load failed"));
      };
      document.head.appendChild(el);
    });
  }
  return xlsxPromise;
}

function fmtKst(ms, withDate = false) {
  if (!ms) return "";
  return new Intl.DateTimeFormat("ko-KR", {
    timeZone: "Asia/Seoul",
    ...(withDate ? { month: "2-digit", day: "2-digit" } : {}),
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).format(new Date(ms));
}

function fmtHm(ms) {
  const totalMin = Math.round(Math.max(0, ms) / MIN);
  return `${Math.floor(totalMin / 60)}:${String(totalMin % 60).padStart(2, "0")}`;
}

function dayKeyKst(ms) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
}

function csvCell(v) {
  const t = String(v ?? "");
  return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/** 오늘 근무 리포트 — 엑셀(요약/배치 상세). 라이브러리를 못 불러오면 CSV(상세)로 대신 받는다. */
export async function exportWorkReport() {
  const nowMs = Date.now();
  await refreshArchivedSeats(nowMs);
  const { list, dayStart, sessionRows } = computeWorkSummary(nowMs);
  const day = dayKeyKst(dayStart);
  const base = `HanPit_근무리포트_${day}`;

  const summaryAoa = [
    [`운영일 ${day} 06:00 ~ ${fmtKst(nowMs, true)} 기준 · 좌석 이력 기준(삭제된 Seat 포함) 대략치`],
    [],
    ["이름", "오늘 근무 (h:mm)", "오늘 근무 (분)", "배치 횟수", "최장 연속 (분)", "지금 상태"],
    ...list.map((p) => [
      p.name,
      fmtHm(p.totalMs),
      Math.round(p.totalMs / MIN),
      p.sessions,
      Math.round(p.longestMs / MIN),
      p.status ? `${p.status} (${fmtShort(p.statusMs)})` : ""
    ])
  ];
  const detailAoa = [
    ["이름", "SEAT", "시작", "종료", "근무 (분)", "구분"],
    ...sessionRows.map((r) => [r.name, r.seat, fmtKst(r.from, true), fmtKst(r.to, true), Math.round(r.ms / MIN), r.reason])
  ];

  try {
    const XLSX = await loadXlsx();
    const wb = XLSX.utils.book_new();
    const ws1 = XLSX.utils.aoa_to_sheet(summaryAoa);
    ws1["!cols"] = [{ wch: 14 }, { wch: 16 }, { wch: 14 }, { wch: 10 }, { wch: 14 }, { wch: 26 }];
    const ws2 = XLSX.utils.aoa_to_sheet(detailAoa);
    ws2["!cols"] = [{ wch: 14 }, { wch: 10 }, { wch: 14 }, { wch: 14 }, { wch: 10 }, { wch: 10 }];
    XLSX.utils.book_append_sheet(wb, ws1, "요약");
    XLSX.utils.book_append_sheet(wb, ws2, "배치 상세");
    XLSX.writeFile(wb, `${base}.xlsx`);
    showToast("엑셀 파일을 내려받았습니다.");
  } catch (err) {
    console.warn("xlsx unavailable, falling back to CSV:", err?.message || err);
    const csv = "\ufeff" + [...summaryAoa.slice(2), [], ...detailAoa].map((row) => row.map(csvCell).join(",")).join("\r\n");
    downloadBlob(new Blob([csv], { type: "text/csv;charset=utf-8" }), `${base}.csv`);
    showToast("엑셀 라이브러리를 불러오지 못해 CSV로 내려받았습니다.", { tone: "warn" });
  }
}
