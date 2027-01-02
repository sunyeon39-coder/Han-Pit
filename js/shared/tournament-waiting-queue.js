import { collection, collectionGroup, doc } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import {
  buildAttendanceInactiveUidSet,
  filterAttendanceRowsForWaitingMerge,
  isInactiveWaitingEntry
} from "./attendance-waiting-filter.js";
import {
  getWaitingRowJoinMs,
  isPersonSeatedInGlobalSeats,
  personExistsInGlobalWaiting,
  waitingPersonIdentityKey,
  waitingRowBelongsToTournament
} from "./waiting-person-identity.js";
import { dedupeWaitingDisplayRows } from "./waiting-row-dedupe.js";
import { isLeftoverFromPreviousDay } from "./attendance-operational-day.js";

// 예전 import 경로 유지
export { buildSeatedIdentitySet, getWaitingRowJoinMs, findGlobalWaitingRowForUid, hasFreshGlobalWaitingForUid, personIdentityMatches, isPersonSeatedInGlobalSeats, isPersonSeatedInIdentitySet, personExistsInGlobalWaiting, waitingRowBelongsToTournament, waitingPersonIdentityKey } from "./waiting-person-identity.js";
export { dedupeWaitingDisplayRows, dedupeGlobalWaitingRows } from "./waiting-row-dedupe.js";

/** 대기자 1명 = 문서 1개 (tournaments/{tid}/global_waiting/{entryId}) */
export function globalWaitingCollectionRef(db, tournamentId) {
  return collection(db, "tournaments", String(tournamentId || "").trim(), "global_waiting");
}

export function globalWaitingDocRef(db, tournamentId, entryId) {
  return doc(db, "tournaments", String(tournamentId || "").trim(), "global_waiting", String(entryId || "").trim());
}

/** 모든 대회에 걸쳐 uid로 찾을 때 (예: 닉네임 동기화) */
export function globalWaitingCollectionGroupRef(db) {
  return collectionGroup(db, "global_waiting");
}

/** 운영자별 "찜한 대기자" 등 — global_waiting 문서 쓰기와 절대 같은 문서를 공유하지 않는다 */
export function operatorPicksDocRef(db, tournamentId) {
  return doc(db, "tournaments", String(tournamentId || "").trim(), "global_waiting_meta", "operatorPicks");
}

function waitingDisplayHasEntry(merged = [], candidate = {}) {
  const cUid = String(candidate.uid || "").trim();
  const cEmail = String(candidate.email || "").trim();
  const cName = String(candidate.name || candidate.nickname || "").trim();
  return merged.some((w) => {
    const wUid = String(w?.uid || "").trim();
    const wEmail = String(w?.email || "").trim();
    const wName = String(w?.name || "").trim();
    if (cUid && wUid && cUid === wUid) return true;
    if (cEmail && wEmail && cEmail === wEmail) return true;
    if (cName && wName && cName === wName) return true;
    return false;
  });
}

function blockFieldsFromWaitingRow(w = {}) {
  if (w?.blockChecked === true) {
    return {
      blockChecked: true,
      blockCheckedAt: w.blockCheckedAt ?? null,
      blockAccumulatedMs: Number(w.blockAccumulatedMs || 0) || 0
    };
  }
  return {
    blockChecked: false,
    blockCheckedAt: null,
    blockAccumulatedMs: Number(w.blockAccumulatedMs || 0) || 0
  };
}

/** getCurrentTournamentWaiting — 행마다 findGlobalWaitingBlockFields 반복 방지 */
export function buildGlobalWaitingBlockIndex(globalWaiting = [], tournamentId = "") {
  const tid = String(tournamentId || "").trim();
  const index = new Map();
  for (const w of globalWaiting || []) {
    if (!waitingRowBelongsToTournament(w, tid)) continue;
    const key = waitingPersonIdentityKey(w);
    if (!key) continue;
    const patch = blockFieldsFromWaitingRow(w);
    const prev = index.get(key);
    if (!prev) index.set(key, patch);
    else if (patch.blockChecked && !prev.blockChecked) index.set(key, patch);
  }
  return index;
}

export function resolveGlobalWaitingBlockFields(index, globalWaiting = [], tournamentId = "", person = {}) {
  const key = waitingPersonIdentityKey(person);
  if (key && index?.has(key)) return index.get(key);
  return findGlobalWaitingBlockFields(globalWaiting, tournamentId, person);
}

export function findGlobalWaitingBlockFields(globalWaiting = [], tournamentId = "", person = {}) {
  const tid = String(tournamentId || "").trim();
  const uid = String(person?.uid || "").trim();
  const email = String(person?.email || "").trim();
  const name = String(person?.name || person?.nickname || "").trim();
  let fallback = null;
  for (const w of globalWaiting || []) {
    if (!waitingRowBelongsToTournament(w, tid)) continue;
    const wUid = String(w?.uid || "").trim();
    const wEmail = String(w?.email || "").trim();
    const wName = String(w?.name || "").trim();
    const samePerson =
      (uid && wUid && uid === wUid) ||
      (email && wEmail && email === wEmail) ||
      (name && wName && name === wName);
    if (!samePerson) continue;
    if (w?.blockChecked === true) {
      return {
        blockChecked: true,
        blockCheckedAt: w.blockCheckedAt ?? null,
        blockAccumulatedMs: Number(w.blockAccumulatedMs || 0) || 0
      };
    }
    fallback = {
      blockChecked: false,
      blockCheckedAt: null,
      blockAccumulatedMs: Number(w.blockAccumulatedMs || 0) || 0
    };
  }
  return fallback;
}

/**
 * 통합배치도 대기 패널·딜러 운영 현황 공통 — 화면에 보이는 대기 목록
 */
export function buildTournamentWaitingDisplayList({
  globalWaiting = [],
  tournamentId = "",
  attendanceInactiveUids = null,
  attendanceCheckedOutUids = null,
  globalSeats = [],
  attendanceFilterReady = false,
  attendanceWaitingRows = []
} = {}) {
  const tid = String(tournamentId || "").trim();
  if (!tid) return [];
  const inactive = attendanceInactiveUids instanceof Set ? attendanceInactiveUids : new Set();
  const checkedOut = attendanceCheckedOutUids instanceof Set ? attendanceCheckedOutUids : new Set();
  const filterReady = attendanceFilterReady === true;

  // global_waiting — 퇴근자는 제외. 미출근·수동 +대기는 유지.
  const waitingBase = (globalWaiting || [])
    .filter((w) => waitingRowBelongsToTournament(w, tid))
    .filter((w) => {
      if (!filterReady) return true;
      const uid = String(w?.uid || "").trim();
      return !(uid && checkedOut.has(uid));
    })
    .filter(
      (w) =>
        !isPersonSeatedInGlobalSeats(globalSeats, {
          uid: w?.uid,
          email: w?.email,
          name: w?.name
        })
    );

  const merged = [...waitingBase];

  for (const item of attendanceWaitingRows || []) {
    const uid = String(item?.uid || "").trim();
    if (filterReady && uid && inactive.has(uid)) continue;
    if (
      isPersonSeatedInGlobalSeats(globalSeats, {
        uid,
        email: item?.email,
        name: item?.nickname || item?.name
      })
    ) {
      continue;
    }
    if (waitingDisplayHasEntry(merged, item)) continue;
    const blockFields =
      findGlobalWaitingBlockFields(globalWaiting, tid, {
        uid,
        email: item?.email,
        name: item?.nickname || item?.name
      }) || null;
    merged.push({
      ...item,
      id: String(item.id || `att_${uid || "row"}`).trim(),
      name: String(item.name || item.nickname || "").trim() || uid || "-",
      ...(blockFields || {})
    });
  }

  // "근무 전"(출근했지만 근무시간 전) — 대기 목록·카운트·TV·교대 추천에서 모두 뺀다.
  // 같은 사람의 다른 행(출근 기록에서 합쳐진 행 등)까지 같이 숨긴다.
  const preShiftRows = waitingBase.filter(isPreShiftWaitingRow);
  const list = dedupeWaitingDisplayRows(merged);
  return preShiftRows.length ? list.filter((w) => !waitingDisplayHasEntry(preShiftRows, w)) : list;
}

/** global_waiting 행 — 관리자가 "근무 전"으로 빼 둔 사람 (preShift) */
export function isPreShiftWaitingRow(raw = {}) {
  return raw?.preShift === true;
}

/**
 * "근무 전" 목록 — 출근은 했지만 관리자가 대기에서 빼 둔 사람(오래 기다린 순).
 * 퇴근했거나 Seat 에 앉아 있으면 제외.
 */
export function buildTournamentPreShiftList({
  globalWaiting = [],
  tournamentId = "",
  attendanceCheckedOutUids = null,
  globalSeats = [],
  attendanceFilterReady = false
} = {}) {
  const tid = String(tournamentId || "").trim();
  if (!tid) return [];
  const checkedOut = attendanceCheckedOutUids instanceof Set ? attendanceCheckedOutUids : new Set();
  const rows = (globalWaiting || [])
    .filter((w) => waitingRowBelongsToTournament(w, tid) && isPreShiftWaitingRow(w))
    .filter((w) => {
      if (attendanceFilterReady !== true) return true;
      const uid = String(w?.uid || "").trim();
      return !(uid && checkedOut.has(uid));
    })
    .filter((w) => !isPersonSeatedInGlobalSeats(globalSeats, { uid: w?.uid, email: w?.email, name: w?.name }));
  return dedupeWaitingDisplayRows(rows).sort(
    (a, b) => (Number(a.preShiftAt) || 0) - (Number(b.preShiftAt) || 0)
  );
}

/** 퇴근·미출근(uid inactive) — Firestore 대기열 정리용 */
export function purgeInactiveFromGlobalWaitingRows(
  globalWaiting = [],
  inactiveUids = null,
  tournamentId = ""
) {
  const tid = String(tournamentId || "").trim();
  const inactive = inactiveUids instanceof Set ? inactiveUids : new Set();
  if (!inactive.size) return globalWaiting || [];
  return (globalWaiting || []).filter((w) => {
    if (tid && !waitingRowBelongsToTournament(w, tid)) return true;
    return !isInactiveWaitingEntry(w, inactive);
  });
}

export function countTournamentWaitingDisplay(options = {}) {
  const { excludeBlocked = false } = options;
  const list = buildTournamentWaitingDisplayList(options);
  if (!excludeBlocked) return list.length;
  return list.filter((w) => !isWaitingBlockedRow(w)).length;
}

export function isWaitingBlockedRow(raw = {}) {
  return raw?.blockChecked === true;
}

/**
 * 통합배치도·딜러 운영 현황 공통 — WAIT 메타(배치 가능, BLOCK 제외)
 */
export function countTournamentWaitingQueue({
  globalWaiting = [],
  tournamentId = "",
  attendanceInactiveUids = null,
  attendanceCheckedOutUids = null,
  seatedUids = null,
  globalSeats = null,
  attendanceFilterReady = false,
  attendanceWaitingRows = [],
  excludeBlocked = true
} = {}) {
  return countTournamentWaitingDisplay({
    globalWaiting,
    tournamentId,
    attendanceInactiveUids,
    attendanceCheckedOutUids,
    globalSeats: Array.isArray(globalSeats) ? globalSeats : [],
    attendanceFilterReady,
    attendanceWaitingRows,
    excludeBlocked
  });
}

/** tournaments/{tid}/global_seats 점유 좌석 수 */
export function countTournamentOccupiedSeats(seats = []) {
  let n = 0;
  for (const s of seats || []) {
    const person = String(s?.person || "").trim();
    if (!person || person === "비어있음") continue;
    n += 1;
  }
  return n;
}

/** index dealerSeatMap 기준 점유 인원 (uid 있는 좌석만) */
export function countTournamentOccupiedFromSeatMap(seatMap = null) {
  if (!(seatMap instanceof Map)) return 0;
  return seatMap.size;
}

/** global_seats 스냅샷 — person 기준 점유 수 (uid 없는 좌석 포함) */
export function countTournamentOccupiedFromGlobalSeats(seats = []) {
  return countTournamentOccupiedSeats(seats);
}

export function buildIndexAttendanceInactiveUids(
  dealerAttendanceMap = null,
  tournamentId = "",
  globalWaiting = []
) {
  const tid = String(tournamentId || "").trim();
  if (!tid || !(dealerAttendanceMap instanceof Map)) return new Set();
  const docs = [];
  dealerAttendanceMap.forEach((data, id) => {
    docs.push({ id, data: () => data || {} });
  });
  return buildAttendanceInactiveUidSet(docs, tid, globalWaiting);
}

export function buildIndexAttendanceWaitingRows(dealerAttendanceMap = null, tournamentId = "") {
  const tid = String(tournamentId || "").trim();
  if (!tid || !(dealerAttendanceMap instanceof Map)) return [];
  const rows = [];
  dealerAttendanceMap.forEach((data, id) => {
    if (!String(id || "").startsWith(`${tid}__`)) return;
    rows.push({ id, ...(data || {}) });
  });
  return filterAttendanceRowsForWaitingMerge(rows);
}

/**
 * global_waiting 에 없지만 출석이 waiting/checked_in 이고 좌석도 없는 사람 — 복구 후보
 */
export function buildMissingGlobalWaitingRestoreList({
  tournamentId = "",
  globalWaiting = [],
  globalSeats = [],
  attendanceWaitingRows = [],
  terminalUids = null,
  resolveJoinedAt = null
} = {}) {
  const tid = String(tournamentId || "").trim();
  if (!tid) return [];
  const terminal = terminalUids instanceof Set ? terminalUids : new Set();
  const resolveJoin =
    typeof resolveJoinedAt === "function"
      ? resolveJoinedAt
      : (row) => getWaitingRowJoinMs(row) || Date.now();
  const missing = [];

  for (const item of attendanceWaitingRows || []) {
    const uid = String(item?.uid || "").trim();
    if (uid && terminal.has(uid)) continue;
    // 어제 퇴근을 안 누른 사람을 오늘 대기자로 되살리지 않는다 — 출근 전인데 대기에 끼고,
    // 딜러 화면은 그 줄을 보고 "이미 출근"으로 바뀌어 출근 버튼이 사라졌다 (2027-01-02)
    if (isLeftoverFromPreviousDay(item)) continue;
    const person = {
      uid,
      email: String(item?.email || "").trim(),
      name: String(item?.nickname || item?.name || "").trim()
    };
    if (!person.uid && !person.email && !person.name) continue;
    if (
      isPersonSeatedInGlobalSeats(globalSeats, {
        uid: person.uid,
        email: person.email,
        name: person.name
      })
    ) {
      continue;
    }
    if (personExistsInGlobalWaiting(globalWaiting, tid, person)) continue;
    missing.push({
      ...person,
      joinedAt: resolveJoin(item)
    });
  }
  return missing;
}
