/** 인건비 표 데이터 — 대회 전체 로그 읽기, 사람별·날짜별 금액/시간 계산, 검색·정렬 (dealer-payroll-table.js 에서 분리) */
import { db } from "../firebase.js";
import {
  collection,
  getDocs,
  query,
  where,
  orderBy,
  limit,
  startAfter
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { computeMyTournamentWorkSummary } from "./dealer-attendance-work-summary.js";
import { defaultPayProfile } from "./dealer-pay-profile.js";
import { buildPayBreakdown } from "./dealer-attendance-pay-calc.js";
import { formatDuration } from "./dealer-attendance-format.js";

const LOG_FETCH_LIMIT = 5000;

/**
 * 대회 전체 인건비 계산에 쓰는 로그는 "최근 N건"이 아니라 전체 기간의 로그가 전부 필요합니다.
 * 단일 limit(5000) 조회만 쓰면 로그가 5000건을 넘는(오래 진행되는/인원 많은) 대회에서
 * orderBy asc + limit 특성상 가장 오래된 5000건만 가져오고 최근 근무일 로그가 통째로
 * 누락되어 최근 날짜 인건비가 0으로 계산되는 사고가 납니다 — startAfter로 끝까지 페이지네이션합니다.
 */
export async function fetchAllTournamentLogs(tournamentId) {
  const out = [];
  let cursor = null;
  try {
    for (;;) {
      const constraints = [
        collection(db, "dealer_attendance_logs"),
        where("tournamentId", "==", tournamentId),
        orderBy("createdAt", "asc")
      ];
      if (cursor) constraints.push(startAfter(cursor));
      constraints.push(limit(LOG_FETCH_LIMIT));

      const snap = await getDocs(query(...constraints));
      if (snap.empty) break;

      snap.docs.forEach((d) => out.push({ id: d.id, ...(d.data() || {}) }));

      if (snap.docs.length < LOG_FETCH_LIMIT) break;
      cursor = snap.docs[snap.docs.length - 1];
    }
    return out;
  } catch (err) {
    console.warn("fetchAllTournamentLogs:", err?.code || err);
    return out;
  }
}

export function groupLogsByUid(logs) {
  const map = new Map();
  for (const log of logs) {
    const uid = String(log.uid || "").trim();
    if (!uid) continue;
    if (!map.has(uid)) map.set(uid, []);
    map.get(uid).push(log);
  }
  return map;
}

export function buildPayrollRows(adminList, logsByUid, profileMap) {
  return adminList.map((item) => {
    const uid = String(item.uid || "").trim();
    const logs = logsByUid.get(uid) || [];
    const summary = computeMyTournamentWorkSummary({ uid }, logs, item);
    const profile = profileMap.get(uid) || defaultPayProfile(uid);
    const breakdown = buildPayBreakdown(summary.sessions, profile);
    return {
      uid,
      name: String(item.nickname || item.email || uid || "Unknown"),
      email: String(item.email || ""),
      // 엑셀 "근무 시간표" 시트(출근~퇴근 막대)용 — payroll-timeline-sheet.js
      sessions: Array.isArray(summary.sessions) ? summary.sessions : [],
      breakdown
    };
  });
}

export function collectDayKeys(rows) {
  const set = new Set();
  rows.forEach((r) => r.breakdown.days.forEach((d) => set.add(d.key)));
  return Array.from(set).sort();
}

export function dayLabelFor(rows, key) {
  for (const r of rows) {
    const found = r.breakdown.days.find((d) => d.key === key);
    if (found) return found.label;
  }
  return key;
}

export function payForDay(row, key) {
  const found = row.breakdown.days.find((d) => d.key === key);
  return found ? found.pay : 0;
}

export function msForDay(row, key) {
  const found = row.breakdown.days.find((d) => d.key === key);
  return found ? Math.max(0, Number(found.ms || 0)) : 0;
}

export function workDayCount(row) {
  return row.breakdown.days.filter((d) => Number(d.ms || 0) > 0).length;
}

export function totalWorkMs(row) {
  return row.breakdown.days.reduce((sum, d) => sum + Math.max(0, Number(d.ms || 0)), 0);
}

export function hoursDecimal(ms = 0) {
  const safe = Math.max(0, Number(ms || 0));
  return Math.round((safe / 3_600_000) * 100) / 100;
}

export function hoursLabel(ms = 0) {
  const safe = Math.max(0, Number(ms || 0));
  if (!safe) return "-";
  return formatDuration(safe);
}

export function filterAndSortRows(rows, keyword = "") {
  const kw = String(keyword || "").trim().toLowerCase();
  return rows
    .filter((r) => !kw || r.name.toLowerCase().includes(kw) || r.email.toLowerCase().includes(kw))
    .sort((a, b) => a.name.localeCompare(b.name, "ko"));
}
