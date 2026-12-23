import { getTournamentId } from "./core-utils.js";
import { IX } from "./state.js";
import { getAttendanceDocId } from "./dealer-attendance-refs.js";
import { applyOperationalDayToAttendance, isAttendanceFromCurrentOperationalDay, isActiveAttendanceStatus } from "../shared/attendance-operational-day.js";
import {
  findGlobalWaitingRowForUid,
  getWaitingRowJoinMs
} from "../shared/tournament-waiting-queue.js";

export function getBaseAttendance(user) {
  if (!user) return null;
  const tournamentId = getTournamentId();
  return IX.dealerAttendanceMap.get(getAttendanceDocId(tournamentId, user.uid)) || null;
}

export function isAttendanceTerminal(status) {
  const s = String(status || "").trim();
  return s === "checked_out" || s === "off";
}

/**
 * 지금 실제로 앉아 있거나 대기 줄에 있으면(TV·통합 배치도가 보여 주는 그대로) 그 상태로 보여 준다.
 * 오늘(운영일) 퇴근한 경우만 퇴근을 지킨다.
 * 예전엔 ① 출석 문서가 없거나(관리자가 바로 대기에 넣거나 앉힌 사람) ② 출근이 이전 운영일(06:00 전)이면
 * "출근 전"으로 바꾼 뒤 좌석·대기를 보지 않아, TV 에선 근무 중인데 내 index 는 계속 "출근 전"이었다
 * (2026-12-23). 관리자 목록(dealer-attendance-admin-list.js applyOpsStatusOverlay)과 같은 순서다.
 */
function overlayLiveSeatOrWaiting(user, row = {}, original = {}) {
  if (!user?.uid) return row;
  if (String(row.status || "").trim() === "checked_out") return row; // 오늘 퇴근 (이전 운영일 퇴근은 이미 off)
  // 이전 운영일 출근을 지운 경우에도 실제 출근 시각은 보여 준다(밤샘 근무)
  const keepCheckedInAt = row.checkedInAt || Number(original?.checkedInAt || 0) || null;

  const seatInfo = IX.dealerSeatMap.get(user.uid);
  if (seatInfo) {
    return {
      ...row,
      status: "assigned",
      checkedInAt: keepCheckedInAt,
      checkedOutAt: null,
      currentEventId: seatInfo.eventId || row.currentEventId || "",
      currentBoxId: seatInfo.boxId || row.currentBoxId || "",
      currentSeatId: seatInfo.seatId || row.currentSeatId || "",
      currentSeatLabel: seatInfo.seatLabel || row.currentSeatLabel || ""
    };
  }
  if (String(row.status || "").trim() === "assigned") return row;

  const tournamentId = getTournamentId();
  const waitRow = findGlobalWaitingRowForUid(IX.globalWaiting, tournamentId, user.uid);
  if (!waitRow) return row;

  const joinMs = getWaitingRowJoinMs(waitRow) || null;
  const keepStatus = String(row.status || "").trim();
  return {
    ...row,
    // 출근 완료·휴식 중에 대기 줄에 있으면 대기로
    status: keepStatus === "break" ? "break" : "waiting",
    checkedInAt: keepCheckedInAt || joinMs,
    checkedOutAt: null,
    statusChangedAt: row.statusChangedAt || joinMs,
    currentEventId: "",
    currentBoxId: "",
    currentSeatId: "",
    currentSeatLabel: ""
  };
}

/** index 이벤트 카드에 없는 eventId 의 좌석은 과거 배치 잔상으로 보고 배치중 판정에서 제외 */
export function seatStillMatchesActiveEventCard(seatInfo) {
  if (!seatInfo) return false;
  const eid = String(seatInfo.eventId || "").trim();
  if (!eid) return false;
  const events = Array.isArray(IX.events) ? IX.events : [];
  return events.some((ev) => String(ev.id || "").trim() === eid);
}

export function getDerivedAttendance(user) {
  if (!user) return null;

  const base = getBaseAttendance(user);
  const raw = base || {
    uid: user.uid,
    nickname: IX.currentUserProfile?.nickname || user.displayName || "Unknown",
    status: "off",
    checkedInAt: null,
    checkedOutAt: null,
    breakStartedAt: null,
    totalBreakMs: 0,
    currentEventId: "",
    currentBoxId: "",
    currentSeatId: "",
    currentSeatLabel: "",
    updatedAt: 0
  };
  // 먼저 운영일(06:00) 정리 → 그다음 실제 좌석·대기를 덮는다 (순서가 반대면 앉아 있어도 "출근 전")
  return overlayLiveSeatOrWaiting(user, applyOperationalDayToAttendance(raw), raw);
}

export function getSessionStartMs(item) {
  const status = String(item?.status || "").trim();
  const checkedInAt = Number(item.checkedInAt || 0);
  const checkedOutAt = Number(item.checkedOutAt || 0);
  const statusChangedAt = Number(item.statusChangedAt || 0);
  const now = Date.now();

  if (!isActiveAttendanceStatus(status) && status !== "checked_out") return 0;

  if (isActiveAttendanceStatus(status)) {
    if (checkedOutAt > 0) {
      if (statusChangedAt > checkedOutAt) return statusChangedAt;
      return 0;
    }
    if (checkedInAt && isAttendanceFromCurrentOperationalDay({ checkedInAt }, now)) {
      return checkedInAt;
    }
    if (statusChangedAt && isAttendanceFromCurrentOperationalDay({ checkedInAt: statusChangedAt }, now)) {
      return statusChangedAt;
    }
    return 0;
  }

  if (!checkedInAt || !isAttendanceFromCurrentOperationalDay({ checkedInAt }, now)) return 0;
  return checkedInAt;
}

export function getWorkingMs(item) {
  const startMs = getSessionStartMs(item);
  if (!startMs) return 0;

  const status = String(item?.status || "").trim();
  const end =
    status === "checked_out" && item.checkedOutAt
      ? Number(item.checkedOutAt || 0)
      : Date.now();
  const total = Math.max(0, end - startMs);
  const currentBreak =
    status === "break" && item.breakStartedAt
      ? Math.max(0, Date.now() - Number(item.breakStartedAt || 0))
      : 0;
  return Math.max(0, total - Number(item.totalBreakMs || 0) - currentBreak);
}

export function normalizeAttendanceDoc(data = {}) {
  return {
    uid: String(data.uid || "").trim(),
    nickname: String(data.nickname || "").trim(),
    email: String(data.email || "").trim(),
    tournamentId: String(data.tournamentId || "").trim(),
    status: String(data.status || "off").trim(),
    checkedInAt: Number(data.checkedInAt || 0) || null,
    checkedOutAt: Number(data.checkedOutAt || 0) || null,
    breakStartedAt: Number(data.breakStartedAt || 0) || null,
    totalBreakMs: Number(data.totalBreakMs || 0) || 0,
    currentEventId: String(data.currentEventId || "").trim(),
    currentBoxId: String(data.currentBoxId || "").trim(),
    currentSeatId: String(data.currentSeatId || "").trim(),
    currentSeatLabel: String(data.currentSeatLabel || "").trim(),
    statusChangedAt: Number(data.statusChangedAt || 0) || null,
    updatedAt: Number(data.updatedAt || 0) || 0
  };
}
