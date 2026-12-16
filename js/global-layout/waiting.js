import { waitingRowMatchesPerson } from "./fs-waiting-merge.js";
import { GL } from "./state.js";
import {
  resolveAttendanceWaitingJoinMs,
  resolveAttendanceWaitingStatusChangedMs
} from "../shared/attendance-operational-day.js";
import {
  waitingRowBelongsToTournament as sharedWaitingRowBelongsToTournament,
  buildTournamentWaitingDisplayList,
  buildTournamentPreShiftList,
  isPersonSeatedInGlobalSeats as sharedIsPersonSeatedInGlobalSeats,
  buildGlobalWaitingBlockIndex,
  resolveGlobalWaitingBlockFields,
  dedupeGlobalWaitingRows,
  waitingPersonIdentityKey
} from "../shared/tournament-waiting-queue.js";
import { makeUid, toMillis } from "./utils.js";
import { bumpGlobalLayoutDataRevision } from "./realtime-ui.js";

// 예전 import 경로 유지
export { setPendingWaitingBlock, mergeIncomingGlobalWaiting, mergeRemoteGlobalWaitingPreservingLocalBlock, applyBlockFieldsToWaitingRow, applyWaitingBlockToWaitingArray, applyWaitingBlockLocal, applyOptimisticWaitingBlockRow } from "./waiting-block.js";
export { getWaitingDisplayStartMs, sortWaitingByOldestDisplayTime, sortWaitingForDisplay, partitionWaitingForMobileDisplay } from "./waiting-sort.js";

export function toPositiveMs(v) {
  const ms = toMillis(v);
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : 0;
}

function findGlobalWaitingForPerson(raw = {}, tournamentId = "") {
  const tid = String(tournamentId || GL.tournamentId || "").trim();
  const wid = String(raw?.id || "").trim();
  const list = Array.isArray(GL.globalWaiting) ? GL.globalWaiting : [];

  if (wid) {
    const byId = list.find(
      (w) => waitingRowBelongsToTournament(w, tid) && String(w?.id || "").trim() === wid
    );
    if (byId) return byId;
  }

  const key = waitingPersonIdentityKey(raw);
  if (!key) return null;
  return (
    list.find(
      (w) => waitingRowBelongsToTournament(w, tid) && waitingPersonIdentityKey(w) === key
    ) || null
  );
}

function copyWaitingBlockFields(row = {}, source = null) {
  if (!source || source.blockChecked !== true) {
    return {
      ...row,
      blockChecked: false,
      blockCheckedAt: null,
      blockAccumulatedMs: 0
    };
  }
  return {
    ...row,
    blockChecked: true,
    blockCheckedAt: source.blockCheckedAt ?? null,
    blockAccumulatedMs: Number(source.blockAccumulatedMs || 0) || 0
  };
}

function personInGlobalWaiting(person = {}, tournamentId = GL.tournamentId) {
  const tid = String(tournamentId || "").trim();
  if (!tid) return false;
  return (GL.globalWaiting || []).some(
    (w) => waitingRowBelongsToTournament(w, tid) && waitingRowMatchesPerson(w, tid, person)
  );
}

function buildAttendanceFallbackWaitingRow(item = {}, attId = "") {
  const uid = String(item?.uid || "").trim();
  const id = String(attId || item?.id || `att_${uid || makeUid("att")}`).trim();
  const row = {
    id,
    uid,
    email: String(item.email || "").trim(),
    name: String(item.name || item.nickname || "").trim() || uid || "-",
    tournamentId: GL.tournamentId,
    joinedAt: resolveAttendanceWaitingJoinMs(item, Date.now()),
    source: "attendance_fallback"
  };
  return copyWaitingBlockFields(row, findGlobalWaitingForPerson({ ...row, id }, GL.tournamentId));
}

export function materializeWaitingInGlobal(waitingId = "") {
  const wid = String(waitingId || "").trim();
  if (!wid || !Array.isArray(GL.globalWaiting)) return null;

  const existing = GL.globalWaiting.find((w) => String(w?.id || "").trim() === wid);
  if (existing) return existing;

  const cached = GL._waitingListCache?.find((w) => String(w?.id || "").trim() === wid);
  if (cached) {
    GL.globalWaiting = [...GL.globalWaiting, { ...cached }];
    return cached;
  }

  for (const item of GL.attendanceWaiting || []) {
    const uid = String(item?.uid || "").trim();
    const attId = String(item.id || `att_${uid || makeUid("att")}`).trim();
    if (attId !== wid && wid !== uid && `att_${uid}` !== wid) continue;
    const row = buildAttendanceFallbackWaitingRow(item, attId);
    GL.globalWaiting = [...GL.globalWaiting, row];
    return row;
  }

  return null;
}

export function getWaitingJoinMs(raw = {}) {
  const keys = ["joinedAt", "createdAt", "joinedAtServer", "addedAt", "carryStartedAt"];
  for (const key of keys) {
    const ms = toPositiveMs(raw?.[key]);
    if (ms > 0) return ms;
  }
  return 0;
}

export function isWaitingBlocked(raw = {}) {
  return raw?.blockChecked === true;
}

/** global_waiting 행 — tournamentId 없는 레거시 데이터도 현재 대회에 포함 */
export function waitingRowBelongsToTournament(row = {}, tournamentId = "") {
  return sharedWaitingRowBelongsToTournament(row, tournamentId || GL.tournamentId);
}

/** BLOCK 체크 직후 상단 카운트용 — Firestore 스냅샷 전 로컬 대기 목록 반영 */
/** Firestore 전 global_waiting 배열을 로컬에 반영 (낙관적 추가·삭제) */
export function replaceGlobalWaitingLocal(nextWaiting = []) {
  GL.globalWaiting = dedupeGlobalWaitingRows(
    Array.isArray(nextWaiting) ? [...nextWaiting] : [],
    GL.tournamentId
  );
  bumpGlobalLayoutDataRevision();
}

export function isPersonSeatedInGlobalSeats(seats, person = {}) {
  return sharedIsPersonSeatedInGlobalSeats(seats, person);
}

/** "근무 전" 목록 (pre-shift.js) — 대기 목록과 같은 입력으로 만든다 */
export function getCurrentTournamentPreShift() {
  const rev = GL.dataRevision || 0;
  if (GL._preShiftListCache && GL._preShiftListCacheRev === rev) return GL._preShiftListCache;
  const list = buildTournamentPreShiftList({
    globalWaiting: GL.globalWaiting,
    tournamentId: GL.tournamentId,
    attendanceCheckedOutUids: GL.attendanceCheckedOutUids,
    globalSeats: GL.globalSeats,
    attendanceFilterReady: GL.attendanceFilterReady === true
  });
  GL._preShiftListCache = list;
  GL._preShiftListCacheRev = rev;
  return list;
}

export function getCurrentTournamentWaiting() {
  const rev = GL.dataRevision || 0;
  if (GL._waitingListCache && GL._waitingListCacheRev === rev) {
    return GL._waitingListCache;
  }

  const tid = String(GL.tournamentId || "").trim();
  const blockIndex = buildGlobalWaitingBlockIndex(GL.globalWaiting, tid);

  const merged = buildTournamentWaitingDisplayList({
    globalWaiting: GL.globalWaiting,
    tournamentId: GL.tournamentId,
    attendanceInactiveUids: GL.attendanceInactiveUids,
    attendanceCheckedOutUids: GL.attendanceCheckedOutUids,
    globalSeats: GL.globalSeats,
    attendanceFilterReady: GL.attendanceFilterReady === true,
    attendanceWaitingRows: GL.attendanceWaiting
  })
    .map((w) => {
      const blockFields = resolveGlobalWaitingBlockFields(
        blockIndex,
        GL.globalWaiting,
        tid,
        w
      );
      return blockFields ? { ...w, ...blockFields } : w;
    })
    .map((w) => {
    if (isWaitingBlocked(w)) return w;
    const rowSource = String(w?.source || "").trim();
    if (rowSource === "seat_swap" || rowSource === "seat_clear" || rowSource === "seat_removed_recovery") return w;
    const uid = String(w?.uid || "").trim();
    if (!uid) return w;
    const att = (GL.attendanceWaiting || []).find((row) => String(row?.uid || "").trim() === uid);
    if (!att) return w;
    const rowJoin = getWaitingJoinMs(w);
    const attWaitChanged = resolveAttendanceWaitingStatusChangedMs(att);
    let healJoin = 0;
    if (attWaitChanged > rowJoin + 3000) {
      healJoin = attWaitChanged;
    } else if (!attWaitChanged) {
      const attJoin = resolveAttendanceWaitingJoinMs(att);
      if (attJoin > rowJoin + 3000) healJoin = attJoin;
    }
    if (healJoin) {
      return { ...w, joinedAt: healJoin };
    }
    return w;
  });

  GL._waitingListCache = merged;
  GL._waitingListCacheRev = rev;
  return merged;
}

/** BLOCK·배치 등 — 화면 id로 대기 행 조회 (출석 fallback·globalWaiting 포함) */
export function resolveWaitingEntryById(waitingId = "") {
  const wid = String(waitingId || "").trim();
  if (!wid) return null;

  const inDisplay = getCurrentTournamentWaiting().find((w) => String(w?.id || "").trim() === wid);
  if (inDisplay) return inDisplay;

  const inactive = GL.attendanceInactiveUids instanceof Set ? GL.attendanceInactiveUids : new Set();

  const fromGlobal = (GL.globalWaiting || []).find((w) => {
    if (!waitingRowBelongsToTournament(w, GL.tournamentId)) return false;
    return String(w?.id || "").trim() === wid;
  });
  if (fromGlobal) return fromGlobal;

  for (const item of GL.attendanceWaiting || []) {
    const uid = String(item?.uid || "").trim();
    const attId = String(item.id || `att_${uid || makeUid("att")}`).trim();
    if (attId !== wid && wid !== uid && `att_${uid}` !== wid) continue;
    if (uid && inactive.has(uid)) return null;
    if (
      uid &&
      !personInGlobalWaiting({
        uid,
        email: item?.email,
        name: item?.nickname || item?.name
      })
    ) {
      return null;
    }
    return buildAttendanceFallbackWaitingRow(item, attId);
  }

  return null;
}

/** 패널에 선택된 대기자 — 목록 필터(이미 좌석)와 무관하게 배치 트랜잭션용으로 조회 */
export function resolveSelectedWaitingForAssign() {
  const selId = String(GL.selectedWaitingId || "").trim();
  if (!selId) return null;
  return resolveWaitingEntryById(selId);
}
