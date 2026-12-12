import { getTournamentId } from "./core-utils.js";
import { IX } from "./state.js";
import { attendanceDocBelongsToTournament } from "./dealer-attendance-refs.js";
import { applyOperationalDayToAttendance, isAttendanceFromCurrentOperationalDay } from "../shared/attendance-operational-day.js";
import {
  buildTournamentWaitingDisplayList,
  buildIndexAttendanceInactiveUids,
  buildIndexAttendanceWaitingRows
} from "../shared/tournament-waiting-queue.js";
import { buildCheckedOutAttendanceUidSet } from "../shared/attendance-waiting-filter.js";

function attendanceDocsFromIndexMap() {
  const docs = [];
  IX.dealerAttendanceMap.forEach((data, id) => {
    docs.push({ id, data: () => data || {} });
  });
  return docs;
}

function buildIndexAttendanceCheckedOutUids(tournamentId = "") {
  return buildCheckedOutAttendanceUidSet(attendanceDocsFromIndexMap(), tournamentId);
}

function buildOpsWaitingIndex(tournamentId = "") {
  const tid = String(tournamentId || "").trim();
  const waitingList = buildTournamentWaitingDisplayList({
    globalWaiting: IX.globalWaiting,
    tournamentId: tid,
    attendanceInactiveUids: buildIndexAttendanceInactiveUids(
      IX.dealerAttendanceMap,
      tid,
      IX.globalWaiting
    ),
    attendanceCheckedOutUids: buildIndexAttendanceCheckedOutUids(tid),
    globalSeats: IX.dealerGlobalSeats,
    attendanceFilterReady: IX.dealerAttendanceMap.size > 0,
    attendanceWaitingRows: buildIndexAttendanceWaitingRows(IX.dealerAttendanceMap, tid)
  });

  const byUid = new Map();
  const byEmail = new Map();
  const byName = new Map();
  for (const row of waitingList) {
    const uid = String(row?.uid || "").trim();
    if (uid) byUid.set(uid, row);
    const email = String(row?.email || "").trim().toLowerCase();
    if (email) byEmail.set(email, row);
    const name = String(row?.name || row?.nickname || "").trim();
    if (name) byName.set(name, row);
  }
  return { byUid, byEmail, byName };
}

function findOpsWaitingRow(item = {}, opsIndex = null) {
  if (!opsIndex) return null;
  const uid = String(item?.uid || "").trim();
  const email = String(item?.email || "").trim().toLowerCase();
  const name = String(item?.nickname || item?.name || "").trim();
  if (uid && opsIndex.byUid.has(uid)) return opsIndex.byUid.get(uid);
  if (email && opsIndex.byEmail.has(email)) return opsIndex.byEmail.get(email);
  if (name && opsIndex.byName.has(name)) return opsIndex.byName.get(name);
  return null;
}

/** 출석 문서 + 통합배치도(대기·좌석) 기준 — Admin 목록에 보이는 실제 운영 상태 */
function applyOpsStatusOverlay(item = {}, opsIndex = null) {
  const uid = String(item?.uid || "").trim();
  const status = String(item?.status || "").trim();
  if (status === "checked_out") return item;
  const checkedOutAt = Number(item?.checkedOutAt || 0);
  if (checkedOutAt > 0 && isAttendanceFromCurrentOperationalDay({ checkedInAt: checkedOutAt })) {
    return item;
  }

  const seat = uid ? IX.dealerSeatMap.get(uid) : null;
  if (seat) {
    return {
      ...item,
      status: "assigned",
      checkedOutAt: null,
      currentEventId: seat.eventId || item.currentEventId || "",
      currentBoxId: seat.boxId || item.currentBoxId || "",
      currentSeatId: seat.seatId || item.currentSeatId || "",
      currentSeatLabel: seat.seatLabel || item.currentSeatLabel || ""
    };
  }

  const incoming = uid ? IX.dealerIncomingSeatMap?.get(uid) : null;
  if (incoming) {
    return {
      ...item,
      status: "assigned",
      checkedOutAt: null,
      currentEventId: incoming.eventId || "",
      currentBoxId: incoming.boxId || "",
      currentSeatId: incoming.seatId || "",
      currentSeatLabel: incoming.seatLabel ? `${incoming.seatLabel} (교대 대기)` : ""
    };
  }

  const waitRow = findOpsWaitingRow(item, opsIndex);
  if (!waitRow) return item;

  const joinMs =
    Number(
      waitRow.joinedAt ||
        waitRow.createdAt ||
        waitRow.joinedAtServer ||
        waitRow.addedAt ||
        0
    ) || null;

  return {
    ...item,
    status: "waiting",
    // 통합 배치도에서 BLOCK 체크된 대기자 — 목록·필터에선 "블락"으로 따로 보여준다
    // (status 는 waiting 유지: 근무 시간 계산 등은 대기와 동일)
    blocked: waitRow.blockChecked === true,
    checkedInAt: item.checkedInAt || joinMs,
    checkedOutAt: null,
    statusChangedAt: item.statusChangedAt || joinMs,
    currentEventId: "",
    currentBoxId: "",
    currentSeatId: "",
    currentSeatLabel: ""
  };
}

function deriveAdminAttendanceRow(raw = {}, opsIndex = null) {
  const normalized = applyOperationalDayToAttendance(raw);
  return applyOpsStatusOverlay(normalized, opsIndex);
}

export function getAdminAttendanceList() {
  const tournamentId = getTournamentId();
  const list = [];
  const seenUids = new Set();
  const opsIndex = buildOpsWaitingIndex(tournamentId);

  IX.dealerAttendanceMap.forEach((value, docId) => {
    if (!attendanceDocBelongsToTournament(docId, tournamentId)) return;
    const derived = deriveAdminAttendanceRow(value, opsIndex);
    if (derived.uid) seenUids.add(String(derived.uid).trim());
    list.push(derived);
  });

  IX.tournamentRosterMap.forEach((roster, uid) => {
    const safeUid = String(uid || "").trim();
    if (!safeUid || seenUids.has(safeUid)) return;
    list.push(
      deriveAdminAttendanceRow(
        {
          uid: safeUid,
          nickname: roster.nickname || "",
          email: roster.email || "",
          tournamentId,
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
        },
        opsIndex
      )
    );
  });

  mergeQueueAndSeatRowsIntoAdminList(list, seenUids, opsIndex, tournamentId);
  return list;
}

function mergeQueueAndSeatRowsIntoAdminList(list, seenUids, opsIndex, tournamentId) {
  const waitingList = buildTournamentWaitingDisplayList({
    globalWaiting: IX.globalWaiting,
    tournamentId,
    attendanceInactiveUids: buildIndexAttendanceInactiveUids(
      IX.dealerAttendanceMap,
      tournamentId,
      IX.globalWaiting
    ),
    attendanceCheckedOutUids: buildIndexAttendanceCheckedOutUids(tournamentId),
    globalSeats: IX.dealerGlobalSeats,
    attendanceFilterReady: IX.dealerAttendanceMap.size > 0,
    attendanceWaitingRows: buildIndexAttendanceWaitingRows(IX.dealerAttendanceMap, tournamentId)
  });

  for (const w of waitingList) {
    const uid = String(w?.uid || "").trim();
    const email = String(w?.email || "").trim().toLowerCase();
    const name = String(w?.name || w?.nickname || "").trim();
    const already = list.some((row) => {
      const rUid = String(row?.uid || "").trim();
      const rEmail = String(row?.email || "").trim().toLowerCase();
      const rName = String(row?.nickname || row?.name || "").trim();
      if (uid && rUid && uid === rUid) return true;
      if (email && rEmail && email === rEmail) return true;
      if (name && rName && name === rName) return true;
      return false;
    });
    if (already) continue;

    const row = deriveAdminAttendanceRow(
      {
        uid: uid || `wait_${name || email || "row"}`,
        nickname: name || uid || "-",
        email: String(w?.email || "").trim(),
        tournamentId,
        status: "waiting",
        checkedInAt: Number(w.joinedAt || w.createdAt || 0) || null,
        checkedOutAt: null,
        breakStartedAt: null,
        totalBreakMs: 0,
        currentEventId: "",
        currentBoxId: "",
        currentSeatId: "",
        currentSeatLabel: "",
        updatedAt: Number(w.joinedAt || w.createdAt || 0) || 0
      },
      opsIndex
    );
    if (uid) seenUids.add(uid);
    list.push(row);
  }

  for (const seat of IX.dealerGlobalSeats || []) {
    const uid = String(seat?.personUid || "").trim();
    const name = String(seat?.person || "").trim();
    if (!name || name === "비어있음") continue;
    if (uid && seenUids.has(uid)) continue;
    const already = list.some((row) => {
      const rUid = String(row?.uid || "").trim();
      const rName = String(row?.nickname || row?.name || "").trim();
      if (uid && rUid && uid === rUid) return true;
      if (!uid && rName && rName === name) return true;
      return false;
    });
    if (already) continue;

    const seatInfo = uid ? IX.dealerSeatMap.get(uid) : null;
    list.push(
      deriveAdminAttendanceRow(
        {
          uid: uid || `seat_${name}`,
          nickname: name,
          email: String(seat?.personEmail || "").trim(),
          tournamentId,
          status: "assigned",
          checkedInAt: seatInfo?.seatedAt || null,
          checkedOutAt: null,
          breakStartedAt: null,
          totalBreakMs: 0,
          currentEventId: seatInfo?.eventId || "",
          currentBoxId: seatInfo?.boxId || "",
          currentSeatId: seatInfo?.seatId || "",
          currentSeatLabel: seatInfo?.seatLabel || "",
          updatedAt: Number(seatInfo?.seatedAt || 0) || 0
        },
        opsIndex
      )
    );
    if (uid) seenUids.add(uid);
  }

  list.sort((a, b) => (a.nickname || "").localeCompare(b.nickname || "", "ko"));
}

/** 출근했지만 관리자가 아직 "근무 시작"을 누르지 않은 사람 (global_waiting preShift — global-layout/pre-shift.js) */
export function isPreShiftUid(uid = "") {
  const u = String(uid || "").trim();
  if (!u) return false;
  const tid = String(getTournamentId() || "").trim();
  return (IX.globalWaiting || []).some((w) => {
    if (String(w?.uid || "").trim() !== u || w?.preShift !== true) return false;
    const wTid = String(w?.tournamentId || "").trim();
    return !wTid || wTid === tid;
  });
}

/** 화면 표시용 상태 — 대기 중 근무 전이면 "pre_shift", BLOCK 이면 "blocked" */
export function adminDisplayStatus(item = {}) {
  const status = String(item?.status || "off").trim() || "off";
  const waitingLike = status === "waiting" || status === "checked_in";
  if (waitingLike && isPreShiftUid(item?.uid)) return "pre_shift";
  if (item?.blocked === true && waitingLike) return "blocked";
  return status;
}

/** Admin 패널 요약 카드 — 목록(`getAdminAttendanceList`)과 동일한 status 기준 */
export function getAdminAttendanceStatusCounts({ assignedSeatCount = null } = {}) {
  const counts = {
    waiting: 0,
    pre_shift: 0,
    blocked: 0,
    assigned: 0,
    checked_out: 0,
    off: 0
  };

  for (const item of getAdminAttendanceList()) {
    const s = adminDisplayStatus(item);
    if (s === "pre_shift") counts.pre_shift += 1;
    else if (s === "blocked") counts.blocked += 1;
    else if (s === "waiting" || s === "checked_in") counts.waiting += 1;
    else if (s === "assigned") counts.assigned += 1;
    else if (s === "checked_out") counts.checked_out += 1;
    else if (s === "off") counts.off += 1;
  }

  if (Number.isFinite(assignedSeatCount)) {
    counts.assigned = assignedSeatCount;
  }

  return counts;
}

function normalizeDealerAdminKeyword(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s || /^[\s\-._]+$/.test(s)) return "";
  return s;
}

export function getFilteredAdminAttendanceList() {
  const base = getAdminAttendanceList();

  const keyword = normalizeDealerAdminKeyword(IX.dealerAdminUi.search);
  let list = base.filter((item) => {
    const name = String(item.nickname || "").toLowerCase();
    const email = String(item.email || "").toLowerCase();
    const status = adminDisplayStatus(item);

    const matchKeyword =
      !keyword ||
      name.includes(keyword) ||
      email.includes(keyword);

    const matchStatus =
      IX.dealerAdminUi.status === "all" ||
      status === IX.dealerAdminUi.status;

    return matchKeyword && matchStatus;
  });

  if (IX.dealerAdminUi.sort === "name") {
    list.sort((a, b) =>
      String(a.nickname || "").localeCompare(String(b.nickname || ""), "ko")
    );
  }

  if (IX.dealerAdminUi.sort === "status") {
    const order = {
      waiting: 1,
      checked_in: 1,
      pre_shift: 1.5,
      blocked: 2,
      assigned: 3,
      checked_out: 4,
      off: 5
    };

    list.sort((a, b) => {
      const ao = order[adminDisplayStatus(a)] ?? 99;
      const bo = order[adminDisplayStatus(b)] ?? 99;
      if (ao !== bo) return ao - bo;
      return String(a.nickname || "").localeCompare(String(b.nickname || ""), "ko");
    });
  }

  if (IX.dealerAdminUi.sort === "recent") {
    list.sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
  }

  return list;
}
