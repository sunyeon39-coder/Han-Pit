/** 근무 요약 — 대상 찾기, 출퇴근 기록 불러오기·합치기, 수정 권한 — dealer-attendance-work-summary-ui.js 에서 분리 */
import { auth, db } from "../firebase.js";
import {
  collection,
  getDocs,
  query,
  where
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { attendanceLogCreatedAtMs } from "../shared/attendance-log-write.js";
import { canShowTournamentOpsUi } from "../shared/tournament-ops-access.js";
import { IX } from "./state.js";
import { getTournamentId } from "./core-utils.js";
import { getDerivedAttendance } from "./dealer-attendance-derived.js";
import { getAdminAttendanceList } from "./dealer-attendance-admin-list.js";
import { computeMyTournamentWorkSummary } from "./dealer-attendance-work-summary.js";

export const LOG_RETENTION_MS = 45 * 24 * 60 * 60 * 1000;

export function getWorkSummaryContext() {
  const user = auth.currentUser;
  const target = IX.workSummaryTarget;
  if (target?.uid) {
    return {
      uid: String(target.uid).trim(),
      nickname: String(target.nickname || "").trim(),
      isAdminTarget: true
    };
  }
  if (!user) return null;
  return {
    uid: user.uid,
    nickname: String(IX.currentUserProfile?.nickname || user.displayName || "").trim(),
    isAdminTarget: false
  };
}

export function getDerivedForWorkSummary(ctx) {
  if (!ctx?.uid) return null;
  if (ctx.isAdminTarget) {
    return (
      getAdminAttendanceList().find((item) => String(item.uid || "").trim() === ctx.uid) || {
        uid: ctx.uid,
        status: "off"
      }
    );
  }
  const user = auth.currentUser;
  return user ? getDerivedAttendance(user) : null;
}

export function logsForWorkSummaryUid(uid) {
  const safeUid = String(uid || "").trim();
  if (!safeUid) return [];
  return (IX.attendanceLogs || []).filter((log) => String(log.uid || "").trim() === safeUid);
}

function normalizeAttendanceLog(log) {
  if (!log || typeof log !== "object") return log;
  return {
    ...log,
    createdAt: attendanceLogCreatedAtMs(log.createdAt) || log.createdAt
  };
}

/** 근무 누적은 운영 로그로 세션을 복원한다 — 모달 열 때 대상 로그를 로드 */
export async function loadAttendanceLogsForUid(uid) {
  const safeUid = String(uid || "").trim();
  const tournamentId = String(getTournamentId() || "").trim();
  if (!safeUid) return [];
  try {
    // 다른 대회 로그까지 전부 읽지 않도록 대회 조건도 서버 쿼리에 건다(등호 조건 2개는 단일 필드 인덱스로 처리됨)
    const constraints = [where("uid", "==", safeUid)];
    if (tournamentId) constraints.push(where("tournamentId", "==", tournamentId));
    const snap = await getDocs(query(collection(db, "dealer_attendance_logs"), ...constraints));
    return snap.docs
      .map((d) => normalizeAttendanceLog({ id: d.id, ...(d.data() || {}) }))
      .filter(
        (log) =>
          !tournamentId || String(log.tournamentId || "").trim() === tournamentId
      );
  } catch (err) {
    console.warn("loadAttendanceLogsForUid:", err?.code || err);
    return null;
  }
}

export function mergeAttendanceLogs(incoming = []) {
  const byId = new Map((IX.attendanceLogs || []).map((l) => [String(l.id || ""), l]));
  for (const log of incoming) {
    byId.set(String(log.id || ""), normalizeAttendanceLog(log));
  }
  IX.attendanceLogs = Array.from(byId.values()).sort(
    (a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0)
  );
}

export function canEditWorkSummaryPay() {
  const user = auth.currentUser;
  return canShowTournamentOpsUi(
    user?.email,
    IX.currentUserProfile,
    getTournamentId(),
    IX.currentTournament
      ? {
          id: IX.currentTournament.id,
          name: IX.currentTournament.name,
          logoText: IX.currentTournament.logoText
        }
      : null,
    user?.uid
  );
}

export function canEditWorkSummarySessions() {
  return canEditWorkSummaryPay();
}

export function canViewWorkSummaryPay() {
  return Boolean(getWorkSummaryContext()?.uid);
}

export function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve(null), ms))
  ]);
}

export function getWorkSummarySessionsForPay() {
  const ctx = getWorkSummaryContext();
  if (!ctx?.uid) return [];
  const derived = getDerivedForWorkSummary(ctx);
  const logs = logsForWorkSummaryUid(ctx.uid);
  return computeMyTournamentWorkSummary({ uid: ctx.uid }, logs, derived).sessions;
}
