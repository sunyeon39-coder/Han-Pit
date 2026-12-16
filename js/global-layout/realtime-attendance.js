/**
 * 통합 배치도 실시간 — 출석(dealer_attendance) 스냅샷 반영과 대기 자동 정리·복구
 * (퇴근한 사람 대기에서 빼기, 출석엔 대기인데 global_waiting 에 없으면 되살리기). realtime.js 에서 분리
 */
import { db } from "../firebase.js";
import { getDocs } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import {
  buildAttendanceInactiveUidSet,
  buildCheckedOutAttendanceUidSet,
  filterAttendanceRowsForWaitingMerge
} from "../shared/attendance-waiting-filter.js";
import {
  isWaitingBlockSavePending,
  isGlobalWaitingWriteInFlight,
  runSerializedGlobalWaitingWrite
} from "./global-waiting-write-lock.js";
import { filterAttendanceDocsForTournament } from "../shared/dealer-attendance-query.js";
import { GL } from "./state.js";
import { rebuildWaitingAfterSeatToWait } from "./fs-waiting-merge.js";
import { bumpGlobalLayoutDataRevision, scheduleGlobalLayoutRealtimeUi } from "./realtime-ui.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import {
  purgeInactiveFromGlobalWaitingRows,
  buildMissingGlobalWaitingRestoreList,
  personExistsInGlobalWaiting,
  globalWaitingCollectionRef,
  dedupeGlobalWaitingRows
} from "../shared/tournament-waiting-queue.js";
import { resolveAttendanceWaitingJoinMs } from "../shared/attendance-operational-day.js";
import { mergeIncomingGlobalWaiting, replaceGlobalWaitingLocal } from "./waiting.js";
import { applyGlobalWaitingArrayDiff } from "./realtime-waiting-recover.js";
import { attendanceWaitingUiFingerprint } from "./realtime-fingerprints.js";

let purgeInactiveWaitingTimer = null;
let restoreMissingWaitingTimer = null;
/** 출석 스냅샷 보관 — global_waiting 도착 후 inactive 재계산용 */
let attendanceInactiveSourceDocs = [];
let lastAttendanceUiFingerprint = "";

/** bindRealtime 이 새로 구독할 때 출석 쪽 보관값을 비운다 */
export function resetAttendanceRealtimeState() {
  attendanceInactiveSourceDocs = [];
  lastAttendanceUiFingerprint = "";
}

/** disposeGlobalLayoutRealtime — 대기 정리·복구 예약 취소 */
export function clearAttendanceHealTimers() {
  if (purgeInactiveWaitingTimer) {
    clearTimeout(purgeInactiveWaitingTimer);
    purgeInactiveWaitingTimer = null;
  }
  if (restoreMissingWaitingTimer) {
    clearTimeout(restoreMissingWaitingTimer);
    restoreMissingWaitingTimer = null;
  }
}

function syncAttendanceByUidFromDocs(docs = []) {
  const map = new Map();
  for (const d of docs || []) {
    const data = typeof d?.data === "function" ? d.data() || {} : d?.data || d || {};
    const uid = String(data.uid || d?.id || "").trim();
    if (uid) map.set(uid, data);
  }
  GL.attendanceByUid = map;
}

export function rebuildGlobalLayoutAttendanceInactiveUids() {
  if (!GL.tournamentId) return;
  GL.attendanceInactiveUids = buildAttendanceInactiveUidSet(
    attendanceInactiveSourceDocs,
    GL.tournamentId,
    GL.globalWaiting
  );
  GL.attendanceCheckedOutUids = buildCheckedOutAttendanceUidSet(
    attendanceInactiveSourceDocs,
    GL.tournamentId
  );
  GL._waitingListCache = null;
  GL._waitingListCacheRev = -1;
}

export function applyDealerAttendanceSnap(snap) {
  if (
    snap.empty &&
    snap.metadata?.fromCache &&
    (attendanceInactiveSourceDocs.length > 0 || GL.attendanceWaiting.length > 0)
  ) {
    return;
  }

  const docs = filterAttendanceDocsForTournament(snap.docs, GL.tournamentId);
  attendanceInactiveSourceDocs = docs;
  syncAttendanceByUidFromDocs(docs);
  GL.attendanceFilterReady = true;
  rebuildGlobalLayoutAttendanceInactiveUids();

  GL.attendanceWaiting = filterAttendanceRowsForWaitingMerge(
    docs.map((d) => ({ id: d.id, ...(d.data() || {}) }))
  ).map(({ id: _id, ...rest }) => rest);

  const nextAttFp = attendanceWaitingUiFingerprint(GL.attendanceWaiting);
  if (nextAttFp === lastAttendanceUiFingerprint) return;
  lastAttendanceUiFingerprint = nextAttFp;

  bumpGlobalLayoutDataRevision();
  scheduleGlobalLayoutRealtimeUi({ waiting: true });
  scheduleHealInactiveOutOfGlobalWaiting();
  scheduleHealMissingWaitingFromAttendance();
}

function scheduleHealInactiveOutOfGlobalWaiting() {
  if (!GL.tournamentId || !GL.attendanceFilterReady) return;
  if (!canManageGlobalLayoutOps()) return;
  if (purgeInactiveWaitingTimer) clearTimeout(purgeInactiveWaitingTimer);
  purgeInactiveWaitingTimer = setTimeout(() => {
    purgeInactiveWaitingTimer = null;
    void healInactiveRowsOutOfGlobalWaiting();
  }, 600);
}

async function healInactiveRowsOutOfGlobalWaiting() {
  if (!GL.tournamentId || GL.waitingMutationInFlight || isWaitingBlockSavePending()) return;
  if (isGlobalWaitingWriteInFlight()) return;
  const checkedOut = buildCheckedOutAttendanceUidSet(attendanceInactiveSourceDocs, GL.tournamentId);
  if (!checkedOut.size) return;

  const localNext = purgeInactiveFromGlobalWaitingRows(
    GL.globalWaiting,
    checkedOut,
    GL.tournamentId
  );
  if (localNext.length === (GL.globalWaiting || []).length) return;

  try {
    const snap = await getDocs(globalWaitingCollectionRef(db, GL.tournamentId));
    const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    const healed = purgeInactiveFromGlobalWaitingRows(list, checkedOut, GL.tournamentId);
    if (healed.length === list.length) return;

    GL.waitingMutationInFlight = true;
    await runSerializedGlobalWaitingWrite(() =>
      applyGlobalWaitingArrayDiff(GL.tournamentId, list, healed)
    );
    replaceGlobalWaitingLocal(mergeIncomingGlobalWaiting(healed, GL.globalWaiting));
    bumpGlobalLayoutDataRevision();
    scheduleGlobalLayoutRealtimeUi({ waiting: true });
  } catch (err) {
    console.warn("healInactiveRowsOutOfGlobalWaiting:", err?.code || err);
  } finally {
    GL.waitingMutationInFlight = false;
  }
}

export function scheduleHealMissingWaitingFromAttendance() {
  if (!GL.tournamentId || !GL.attendanceFilterReady) return;
  if (Date.now() < (GL.localMutationUntil || 0)) return;
  if (restoreMissingWaitingTimer) clearTimeout(restoreMissingWaitingTimer);
  restoreMissingWaitingTimer = setTimeout(() => {
    restoreMissingWaitingTimer = null;
    void healMissingWaitingFromAttendance();
  }, 1200);
}


/** 출석 문서에 waiting 이 있는데 global_waiting 에 없으면 복구 (운영자·일반 유저 공통) */
async function healMissingWaitingFromAttendance() {
  if (!GL.tournamentId || GL.waitingMutationInFlight || !GL.attendanceFilterReady) return;
  if (Date.now() < (GL.localMutationUntil || 0)) return;
  if (isWaitingBlockSavePending() || isGlobalWaitingWriteInFlight()) return;

  const checkedOut = buildCheckedOutAttendanceUidSet(attendanceInactiveSourceDocs, GL.tournamentId);
  const missing = buildMissingGlobalWaitingRestoreList({
    tournamentId: GL.tournamentId,
    globalWaiting: GL.globalWaiting,
    globalSeats: GL.globalSeats,
    attendanceWaitingRows: GL.attendanceWaiting,
    terminalUids: checkedOut,
    resolveJoinedAt: (row) => resolveAttendanceWaitingJoinMs(row, Date.now())
  });

  if (!missing.length) return;

  try {
    GL.waitingMutationInFlight = true;
    let healed = null;
    await runSerializedGlobalWaitingWrite(async () => {
      const snap = await getDocs(globalWaitingCollectionRef(db, GL.tournamentId));
      const startArr = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      let waitingArr = [...startArr];
      const now = Date.now();
      let changed = false;

      for (const person of missing) {
        const uid = String(person?.uid || "").trim();
        if (uid && checkedOut.has(uid)) continue;
        if (personExistsInGlobalWaiting(waitingArr, GL.tournamentId, person)) continue;
        const joinMs = Number(person.joinedAt || 0) || now;
        // 방금 출근한 사람(출근 저장 → 대기 행 저장 사이)이면 근무 전으로 복구 — 대기에 먼저 끼지 않게
        const att = uid ? GL.attendanceByUid?.get?.(uid) : null;
        // 출근 시각만 본다 — 예전엔 없으면 statusChangedAt(Seat 비우기·교대로 방금 바뀜)을 써서
        // 오래 일한 사람도 "방금 출근"으로 보고 근무 전으로 복구했다.
        const checkInMs = Number(att?.checkedInAt || 0) || 0;
        const freshCheckIn = checkInMs > 0 && now - checkInMs < 10 * 60 * 1000;
        waitingArr = rebuildWaitingAfterSeatToWait(waitingArr, GL.tournamentId, person, joinMs, {
          source: "attendance_restore",
          ...(freshCheckIn ? { preShift: true, preShiftAt: now } : {}),
          ...(person.uid ? { id: `w_${person.uid}` } : {})
        });
        changed = true;
      }
      if (!changed) return;

      waitingArr = dedupeGlobalWaitingRows(waitingArr, GL.tournamentId);
      healed = waitingArr;
      await applyGlobalWaitingArrayDiff(GL.tournamentId, startArr, waitingArr);
    });

    if (healed) {
      console.info(
        "[healMissingWaitingFromAttendance] restored",
        missing.length,
        "row(s) for",
        GL.tournamentId
      );
      replaceGlobalWaitingLocal(
        mergeIncomingGlobalWaiting(healed, GL.globalWaiting)
      );
      bumpGlobalLayoutDataRevision();
      scheduleGlobalLayoutRealtimeUi({ waiting: true });
    }
  } catch (err) {
    console.warn("healMissingWaitingFromAttendance:", err?.code || err);
  } finally {
    GL.waitingMutationInFlight = false;
  }
}
