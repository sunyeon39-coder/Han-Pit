import { db, auth } from "../firebase.js";
import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  getDocsFromServer,
  onSnapshot,
  runTransaction,
  serverTimestamp,
  setDoc
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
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
import {
  dealerAttendanceQueryForTournament,
  filterAttendanceDocsForTournament
} from "../shared/dealer-attendance-query.js";
import { GL } from "./state.js";
import { updateGlobalLayoutWaitingMeta } from "./meta-ui.js";
import { applyOperatorPicksFromDoc } from "./waiting-picks.js";
import { getAttendanceRef, isEmptyPerson, dedupeGlobalSeats, normalizeGlobalSeatFromFirestore, getGlobalSeatSeatedAtMs } from "./utils.js";
import { rebuildWaitingAfterSeatToWait, waitingRowMatchesPerson } from "./fs-waiting-merge.js";
import {
  bumpGlobalLayoutDataRevision,
  scheduleGlobalLayoutRealtimeUi
} from "./realtime-ui.js";
import {
  shouldIgnoreStaleGlobalLayoutSnapshot,
  shouldSkipSeatRecoveryNow
} from "./layout-mutation-guard.js";
import { layoutIsMobile } from "../layout/layout-main-route-env.js";
import {
  maybeShowOptimisticSeatAlertFromSeats,
  triggerOptimisticMobileSeatAssignedAlert
} from "../shared/optimistic-seat-assigned-notify.js";
import { buildSeatAssignedTargetUrl, SEAT_SWAP_REVEAL_DELAY_MS } from "../shared/seat-notification-push.js";
import {
  isFirestoreQuotaCoolingDown,
  noteFirestoreQuotaExceeded
} from "../shared/firestore-quota-guard.js";
import { runFirestoreReadWithRetry } from "../shared/firestore-read-retry.js";
import { raceFirestoreTimeout } from "../shared/load-user-profile.js";
import { showFirestoreStallBanner } from "../shared/firestore-stall-recovery.js";
import { writeGlobalSeatsCache } from "./global-seats-session-cache.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import { buildSeatHistoryEntry, appendSeatHistoryPatch } from "./seat-history.js";
import {
  purgeInactiveFromGlobalWaitingRows,
  buildMissingGlobalWaitingRestoreList,
  personExistsInGlobalWaiting,
  isPersonSeatedInGlobalSeats,
  globalWaitingCollectionRef,
  globalWaitingDocRef,
  operatorPicksDocRef
} from "../shared/tournament-waiting-queue.js";
import { invalidateWaitingPanelFingerprint } from "./panel-ui.js";
import { watchRemoteStagedSeats } from "./remote-staged-seats.js";
import { watchRotationChains } from "./rotation-chain.js";
import { scheduleChainGroupsRender } from "./chain-groups.js";
import { watchDealerGames } from "./dealer-games.js";
import { watchConnectionStatus } from "./connection-status.js";
import { watchDisplaySettings } from "./display-settings.js";
import { resolveAttendanceWaitingJoinMs } from "../shared/attendance-operational-day.js";
import { mergeIncomingGlobalWaiting, replaceGlobalWaitingLocal } from "./waiting.js";
import { dedupeGlobalWaitingRows } from "../shared/tournament-waiting-queue.js";
import { renderGlobalLayoutTopicBar } from "./topic-bar.js";
import { diffGlobalWaitingRows } from "./waiting-entry-refs.js";

/**
 * 힐링/복구성 백그라운드 작업은 완벽한 원자성보다 "바뀐 것만 건드리기"가 더 중요해서
 * 트랜잭션 대신 병렬 setDoc/deleteDoc으로 처리한다(다음 힐링 패스에서 자연히 수렴한다).
 */
async function applyGlobalWaitingArrayDiff(tournamentId, prevArr = [], nextArr = []) {
  const { toSet, toDelete } = diffGlobalWaitingRows(prevArr, nextArr);
  const writes = [
    ...toSet.map(({ id, data }) => setDoc(globalWaitingDocRef(db, tournamentId, id), data)),
    ...toDelete.map((id) => deleteDoc(globalWaitingDocRef(db, tournamentId, id)))
  ];
  if (writes.length) await Promise.all(writes);
}

/** Firestore 전파 전 캐시 스냅샷이 방금 배치한 좌석을 비우는 것 방지 */
const RECENT_LOCAL_SEAT_MS = 12000;
let seatRecoverDebounceTimer = null;
/** 좌석 관련 쓰기가 진행 중인지 — 개별 트랜잭션(seatMutationInFlight) 또는 배치확인
 * 일괄 처리 전체(batchSeatMutationDepth) 어느 쪽이든 진행 중이면 실시간 스냅샷을
 * 미루고 재시도 큐로 보낸다(개별 좌석이 하나씩 뚝뚝 반영되는 것 방지). */
function isSeatMutationBusy() {
  return GL.seatMutationInFlight === true || (GL.batchSeatMutationDepth || 0) > 0;
}

let purgeInactiveWaitingTimer = null;
let restoreMissingWaitingTimer = null;
/** 출석 스냅샷 보관 — global_waiting 도착 후 inactive 재계산용 */
let attendanceInactiveSourceDocs = [];
let lastSeatsUiFingerprint = "";
let lastWaitingUiFingerprint = "";
let lastAttendanceUiFingerprint = "";
let seatSnapshotReceived = false;
/** 서버 기준 좌석 동기화 완료(또는 서버에 좌석 0건 확인) */
let globalSeatsServerSynced = false;

/** 좌석 onSnapshot 이 한 번이라도 콜백을 받았는지 — 캐시 멈춤(hang) 감지용 */
export function hasReceivedGlobalSeatsSnapshot() {
  return seatSnapshotReceived;
}

export function hasGlobalSeatsServerSynced() {
  return globalSeatsServerSynced;
}

function globalSeatsUiFingerprint(seats = []) {
  return seats
    .map((s) =>
      [
        String(s?.seatId || "").trim(),
        String(s?.person || "").trim(),
        String(s?.personUid || "").trim(),
        String(s?.label ?? s?.no ?? ""),
        Number(s?.seatedAt || 0) || 0,
        Number(s?.order || 0) || 0,
        String(s?.status || ""),
        // 스왑(교대) 예약은 person/seatedAt/status가 그대로라 위 필드만으로는 변화가
        // 안 잡힌다 — incomingPerson만 새로 생겨도 fingerprint가 그대로여서 이 변화를
        // "UI 변경 없음"으로 오판, 캔버스(renderSeats)가 스킵되고 딜러 명단 등 다른
        // 경로만 최신으로 보이는 원인이었다.
        String(s?.incomingPerson || "").trim(),
        String(s?.incomingPersonUid || "").trim(),
        Number(s?.incomingAt || 0) || 0,
        s?.instantConfirm === true ? 1 : 0,
        String(s?.alertKind || "").trim(),
        s?.alertActive === true ? 1 : 0,
        // 밀어내기 교대 계획(배치확인 후 기록) — 미리보기 라벨이 바로 바뀌게
        Number(s?.rotationChain?.plannedAt || 0) || 0
      ].join(":")
    )
    .join("|");
}

function globalWaitingUiFingerprint(arr = []) {
  return arr
    .map((w) =>
      [
        String(w?.id || "").trim(),
        String(w?.name || "").trim(),
        String(w?.uid || "").trim(),
        w?.blockChecked === true ? 1 : 0,
        Number(w?.joinedAt || w?.createdAt || 0) || 0,
        Number(w?.blockAccumulatedMs || 0) || 0
      ].join(":")
    )
    .join("|");
}

function attendanceWaitingUiFingerprint(rows = []) {
  return (rows || [])
    .map((row) =>
      [
        String(row?.uid || "").trim(),
        String(row?.status || "").trim(),
        Number(row?.statusChangedAt || row?.checkedInAt || 0) || 0,
        Number(row?.checkedOutAt || 0) || 0
      ].join(":")
    )
    .sort()
    .join("|");
}

function disposeGlobalLayoutRealtime() {
  if (GL.stopSeatWatch) {
    GL.stopSeatWatch();
    GL.stopSeatWatch = null;
  }
  if (GL.stopWaitingWatch) {
    GL.stopWaitingWatch();
    GL.stopWaitingWatch = null;
  }
  if (GL.stopOperatorPicksWatch) {
    GL.stopOperatorPicksWatch();
    GL.stopOperatorPicksWatch = null;
  }
  if (GL.stopOperatorStagedWatch) {
    GL.stopOperatorStagedWatch();
    GL.stopOperatorStagedWatch = null;
  }
  if (GL.stopRotationChainWatch) {
    GL.stopRotationChainWatch();
    GL.stopRotationChainWatch = null;
  }
  GL.stopDealerGamesWatch?.();
  GL.stopDealerGamesWatch = null;
  GL.stopConnectionWatch?.();
  GL.stopConnectionWatch = null;
  if (GL.stopDisplaySettingsWatch) {
    GL.stopDisplaySettingsWatch();
    GL.stopDisplaySettingsWatch = null;
  }
  if (GL.stopAttendanceWatch) {
    GL.stopAttendanceWatch();
    GL.stopAttendanceWatch = null;
  }
  if (GL.stopTopicWatch) {
    GL.stopTopicWatch();
    GL.stopTopicWatch = null;
  }
  if (seatRecoverDebounceTimer) {
    clearTimeout(seatRecoverDebounceTimer);
    seatRecoverDebounceTimer = null;
  }
  if (purgeInactiveWaitingTimer) {
    clearTimeout(purgeInactiveWaitingTimer);
    purgeInactiveWaitingTimer = null;
  }
  if (restoreMissingWaitingTimer) {
    clearTimeout(restoreMissingWaitingTimer);
    restoreMissingWaitingTimer = null;
  }
}

function scheduleRecoverRemovedSeatPeople(removedSeats, currentSeats) {
  if (seatRecoverDebounceTimer) clearTimeout(seatRecoverDebounceTimer);
  seatRecoverDebounceTimer = setTimeout(() => {
    seatRecoverDebounceTimer = null;
    void recoverRemovedSeatPeopleToWaiting(removedSeats, currentSeats).catch((err) => {
      console.error("recoverRemovedSeatPeopleToWaiting error:", err);
    });
  }, 600);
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

function rebuildGlobalLayoutAttendanceInactiveUids() {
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

function purgeSeatedPeopleFromGlobalWaitingLocal() {
  if (!Array.isArray(GL.globalWaiting) || !GL.globalWaiting.length) return false;
  const next = GL.globalWaiting.filter(
    (w) =>
      !isPersonSeatedInGlobalSeats(GL.globalSeats, {
        uid: w?.uid,
        email: w?.email,
        name: w?.name
      })
  );
  if (next.length === GL.globalWaiting.length) return false;
  GL.globalWaiting = next;
  GL._waitingListCache = null;
  GL._waitingListCacheRev = -1;
  invalidateWaitingPanelFingerprint();
  return true;
}

function applyDealerAttendanceSnap(snap) {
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

function scheduleHealMissingWaitingFromAttendance() {
  if (!GL.tournamentId || !GL.attendanceFilterReady) return;
  if (Date.now() < (GL.localMutationUntil || 0)) return;
  if (restoreMissingWaitingTimer) clearTimeout(restoreMissingWaitingTimer);
  restoreMissingWaitingTimer = setTimeout(() => {
    restoreMissingWaitingTimer = null;
    void healMissingWaitingFromAttendance();
  }, 1200);
}

export { scheduleHealMissingWaitingFromAttendance };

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
        const checkInMs = Number(att?.checkedInAt || att?.statusChangedAt || 0) || 0;
        const freshCheckIn = !checkInMs || now - checkInMs < 10 * 60 * 1000;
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

function shouldKeepLocalSeatOverRemoteEmpty(prevSeat, nextSeat) {
  const prevName = String(prevSeat?.person || "").trim();
  const nextName = String(nextSeat?.person || "").trim();
  if (isEmptyPerson(prevName) || !isEmptyPerson(nextName)) return false;
  const seatedAt = getGlobalSeatSeatedAtMs(prevSeat);
  if (!seatedAt) return false;
  return Date.now() - seatedAt < RECENT_LOCAL_SEAT_MS;
}

/**
 * 방금 로컬에서 비운(clearSeat/dedup) 좌석 — 아직 이 변경이 반영되지 않은(지연/캐시) 서버
 * 스냅샷이 "여전히 점유중"으로 도착해도, 짧은 유예 시간 동안은 되돌리지 않는다. 안 그러면
 * 비우기 확인 직후 잠깐 원래 사람이 다시 보였다가 실제 커밋된 스냅샷이 도착해야 비워지는
 * 것처럼 보여 "즉각 안 비워진다"는 체감 지연이 생긴다 — shouldKeepLocalSeatOverRemoteEmpty의
 * 반대 방향 버전.
 */
function shouldKeepLocalSeatOverRemoteOccupied(prevSeat, nextSeat) {
  const prevName = String(prevSeat?.person || "").trim();
  const nextName = String(nextSeat?.person || "").trim();
  if (!isEmptyPerson(prevName) || isEmptyPerson(nextName)) return false;
  const clearedAt = Number(prevSeat?.__localClearedAt || 0);
  if (!clearedAt) return false;
  // 비운 뒤에 새로 앉힌 배치(seatedAt이 비운 시각 이후)는 지연 스냅샷이 아니라 진짜 새
  // 상태다 — 이것까지 막으면 방금 한 배치가 화면에 안 뜬다.
  const nextSeatedAt = Number(nextSeat?.seatedAt?.toMillis?.() ?? nextSeat?.seatedAt ?? 0) || 0;
  if (nextSeatedAt >= clearedAt - 2000) return false;
  return Date.now() - clearedAt < RECENT_LOCAL_SEAT_MS;
}

function isRecentLocalSeatAdd(seat) {
  const sid = String(seat?.seatId || "").trim();
  // setDoc 이 아직 안 끝난(pending) 좌석이면 시간 유예와 무관하게 계속 보존한다.
  // 네트워크가 느려서 12초(RECENT_LOCAL_SEAT_MS)를 넘겨도, 저장이 실제로 끝날 때까지는
  // "아직 스냅샷에 없다"는 이유만으로 캔버스에서 지우면 안 된다.
  if (sid && GL.pendingLocalSeatIds?.has(sid)) return true;
  const addedAt = Number(seat?.__localAddedAt || 0);
  if (!addedAt) return false;
  return Date.now() - addedAt < RECENT_LOCAL_SEAT_MS;
}

function mergeGlobalSeatsFromSnapshot(prevSeats = [], nextSeats = []) {
  const prevById = new Map();
  for (const seat of prevSeats) {
    const sid = String(seat?.seatId || "").trim();
    if (sid) prevById.set(sid, seat);
  }
  const nextIds = new Set(
    nextSeats.map((s) => String(s?.seatId || "").trim()).filter(Boolean)
  );
  const merged = nextSeats.map((next) => {
    const sid = String(next?.seatId || "").trim();
    const prev = sid ? prevById.get(sid) : null;
    if (!prev) return next;
    if (shouldKeepLocalSeatOverRemoteEmpty(prev, next)) {
      return {
        ...next,
        person: prev.person,
        personUid: prev.personUid,
        personEmail: prev.personEmail,
        seatedAt: prev.seatedAt,
        status: prev.status || next.status || "occupied"
      };
    }
    if (shouldKeepLocalSeatOverRemoteOccupied(prev, next)) {
      return {
        ...next,
        person: "비어있음",
        personUid: "",
        personEmail: "",
        seatedAt: null,
        status: "empty",
        __localClearedAt: prev.__localClearedAt
      };
    }
    return next;
  });
  // 방금 로컬에서 만든 좌석이 아직 서버 스냅샷에 반영되기 전이라면
  // 스냅샷 목록에 없더라도 잠시 유지한다 — 생성 도중 박스가 사라지는 것 방지.
  const preservedLocalAdds = prevSeats.filter((seat) => {
    const sid = String(seat?.seatId || "").trim();
    if (!sid || nextIds.has(sid)) return false;
    return isRecentLocalSeatAdd(seat);
  });
  return preservedLocalAdds.length ? [...merged, ...preservedLocalAdds] : merged;
}

function personIdentityKey(person = {}) {
  const uid = String(person.uid || "").trim();
  const email = String(person.email || "").trim().toLowerCase();
  const name = String(person.name || "").trim();
  if (uid) return `uid:${uid}`;
  if (email) return `email:${email}`;
  if (name) return `name:${name}`;
  return "";
}

function isPersonStillSeated(seats = [], person = {}) {
  const uid = String(person.uid || "").trim();
  const email = String(person.email || "").trim().toLowerCase();
  const name = String(person.name || "").trim();
  return seats.some((s) => {
    if (isEmptyPerson(String(s?.person || "").trim())) return false;
    const sUid = String(s?.personUid || "").trim();
    const sEmail = String(s?.personEmail || "").trim().toLowerCase();
    const sName = String(s?.person || "").trim();
    if (uid && sUid && uid === sUid) return true;
    if (email && sEmail && email === sEmail) return true;
    if (!uid && !email && name && sName === name) return true;
    return false;
  });
}

async function recoverRemovedSeatPeopleToWaiting(removedSeats = [], currentSeats = []) {
  if (!GL.tournamentId || !Array.isArray(removedSeats) || !removedSeats.length) return;
  const people = [];
  const seen = new Set();
  for (const seat of removedSeats) {
    const person = {
      uid: String(seat?.personUid || "").trim(),
      email: String(seat?.personEmail || "").trim(),
      name: String(seat?.person || "").trim()
    };
    if (isEmptyPerson(person.name)) continue;
    const key = personIdentityKey(person);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (isPersonStillSeated(currentSeats, person)) continue;
    people.push(person);
  }
  if (!people.length) return;

  const now = Date.now();
  await runSerializedGlobalWaitingWrite(async () => {
    const snap = await getDocs(globalWaitingCollectionRef(db, GL.tournamentId));
    const startArr = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    let nextWaiting = startArr;
    const attendanceWrites = [];
    for (const p of people) {
      if (startArr.some((w) => waitingRowMatchesPerson(w, GL.tournamentId, p))) continue;
      nextWaiting = rebuildWaitingAfterSeatToWait(nextWaiting, GL.tournamentId, p, now, {
        source: "seat_removed_recovery",
        resetJoinedAt: true
      });
      if (!p.uid) continue;
      attendanceWrites.push(
        setDoc(
          getAttendanceRef(db, GL.tournamentId, p.uid),
          {
            uid: p.uid,
            email: p.email,
            name: p.name,
            tournamentId: GL.tournamentId,
            status: "waiting",
            statusChangedAt: now,
            updatedAt: now,
            updatedAtServer: serverTimestamp()
          },
          { merge: true }
        )
      );
    }
    await Promise.all([
      ...attendanceWrites,
      applyGlobalWaitingArrayDiff(GL.tournamentId, startArr, nextWaiting)
    ]);
  });
}

function seatPersonIsSame(prev, next) {
  const pUid = String(prev?.personUid || "").trim();
  const nUid = String(next?.personUid || "").trim();
  if (pUid && nUid) return pUid === nUid;
  const pEmail = String(prev?.personEmail || "").trim().toLowerCase();
  const nEmail = String(next?.personEmail || "").trim().toLowerCase();
  if (pEmail && nEmail) return pEmail === nEmail;
  const pName = String(prev?.person || "").trim();
  const nName = String(next?.person || "").trim();
  return !!pName && pName === nName;
}

function seatHistoryEntryMatches(a, b) {
  const aUid = String(a?.personUid || "").trim();
  const bUid = String(b?.personUid || "").trim();
  const aName = String(a?.person || "").trim();
  const bName = String(b?.person || "").trim();
  const samePerson = aUid && bUid ? aUid === bUid : !!aName && aName === bName;
  if (!samePerson) return false;
  const aSeated = Number(a?.seatedAt) || 0;
  const bSeated = Number(b?.seatedAt) || 0;
  // 같은 사람의 같은 착석 구간이면(±3s) 동일 항목으로 간주 → 중복 기록 방지
  return Math.abs(aSeated - bSeated) < 3000;
}

/**
 * 좌석 점유자가 바뀌었는데(비우기·교체·이동 등) 어떤 쓰기 경로가 seatHistory 를
 * 남기지 못한 경우를 스냅샷 비교로 감지해 누락분만 채운다. 이미 기록된 항목은 건너뛴다.
 */
function detectSeatHistoryGaps(prevSeats, nextBySeatId, now) {
  const gaps = [];
  for (const prev of prevSeats || []) {
    const sid = String(prev?.seatId || "").trim();
    if (!sid) continue;
    const next = nextBySeatId.get(sid);
    if (!next) continue;
    const prevName = String(prev.person || "").trim();
    if (isEmptyPerson(prevName)) continue;
    if (seatPersonIsSame(prev, next)) continue;

    const nextName = String(next.person || "").trim();
    const reason = isEmptyPerson(nextName) ? "clear" : "replace";
    const entry = buildSeatHistoryEntry({
      person: prevName,
      personUid: prev.personUid,
      personEmail: prev.personEmail,
      seatedAt: getGlobalSeatSeatedAtMs(prev) || Number(prev.seatedAt) || 0,
      leftAt: now,
      reason
    });
    if (!entry) continue;

    const existing = Array.isArray(next.seatHistory) ? next.seatHistory : [];
    if (existing.some((h) => seatHistoryEntryMatches(h, entry))) continue;

    const docId = String(next.__firestoreDocId || "").trim();
    if (!docId) continue;
    gaps.push({ docId, entry });
  }
  return gaps;
}

async function persistSeatHistoryGaps(gaps) {
  if (!gaps?.length || !GL.tournamentId) return;
  for (const gap of gaps) {
    const ref = doc(db, "tournaments", GL.tournamentId, "global_seats", gap.docId);
    try {
      await runTransaction(db, async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists()) return;
        const data = snap.data() || {};
        const existing = Array.isArray(data.seatHistory) ? data.seatHistory : [];
        if (existing.some((h) => seatHistoryEntryMatches(h, gap.entry))) return;
        const next = appendSeatHistoryPatch(existing, gap.entry);
        if (!next) return;
        tx.set(ref, { seatHistory: next }, { merge: true });
      });
    } catch (err) {
      console.warn("persistSeatHistoryGaps:", err?.code || err);
    }
  }
}

function logFirestoreWatchError(label, err) {
  const code = String(err?.code || "").trim();
  if (code === "already-exists") {
    console.warn(`${label}: listener target conflict (${code})`);
    return;
  }
  console.error(`${label}:`, err);
}

function applyGlobalSeatsFromSnapshot(snap, prevSeatsRef = { value: [] }) {
  const nextSeats = dedupeGlobalSeats(
    (snap?.docs || []).map((d) => normalizeGlobalSeatFromFirestore(d.data() || {}, d.id))
  );
  const mergedSeats = mergeGlobalSeatsFromSnapshot(GL.globalSeats, nextSeats);
  const nextSeatIds = new Set(
    mergedSeats.map((s) => String(s?.seatId || "").trim()).filter(Boolean)
  );
  const nextBySeatId = new Map(
    nextSeats.map((s) => [String(s?.seatId || "").trim(), s])
  );
  const removedOccupiedSeats = prevSeatsRef.value.filter((s) => {
    const sid = String(s?.seatId || "").trim();
    if (!sid || !nextSeatIds.has(sid)) return false;
    const next = nextBySeatId.get(sid);
    if (!next) return false;
    const prevName = String(s?.person || "").trim();
    const nextName = String(next?.person || "").trim();
    return !isEmptyPerson(prevName) && isEmptyPerson(nextName);
  });

  const historyGaps = prevSeatsRef.value.length
    ? detectSeatHistoryGaps(prevSeatsRef.value, nextBySeatId, Date.now())
    : [];

  const prevCount = prevSeatsRef.value?.length || 0;

  GL.globalSeats = mergedSeats;
  const purgedSeatedWaiting = purgeSeatedPeopleFromGlobalWaitingLocal();
  bumpGlobalLayoutDataRevision();
  prevSeatsRef.value = mergedSeats;
  if (!snap?.metadata?.fromCache || mergedSeats.length) {
    writeGlobalSeatsCache(GL.tournamentId, mergedSeats);
  }
  if (!snap?.metadata?.fromCache) {
    globalSeatsServerSynced = true;
  }

  const seatsFp = globalSeatsUiFingerprint(mergedSeats);
  const seatsUiChanged = seatsFp !== lastSeatsUiFingerprint;
  lastSeatsUiFingerprint = seatsFp;

  if (layoutIsMobile()) {
    maybeShowOptimisticSeatAlertFromSeats(mergedSeats, {
      user: GL.currentUser || auth.currentUser,
      profile: GL.userProfile,
      buildTargetUrl: (eventId, boxId) => buildSeatAssignedTargetUrl(GL.tournamentId, eventId, boxId),
      showAlert: (payload) => triggerOptimisticMobileSeatAssignedAlert(payload),
      revealDelayMs: SEAT_SWAP_REVEAL_DELAY_MS
    });
  }

  if (seatsUiChanged || purgedSeatedWaiting || (mergedSeats.length > 0 && prevCount === 0)) {
    scheduleGlobalLayoutRealtimeUi({ seats: true, seatPanel: true, waiting: true });
  }

  return { mergedSeats, removedOccupiedSeats, nextSeats, historyGaps };
}

async function refreshGlobalWaitingFromServerOnce() {
  if (isFirestoreQuotaCoolingDown()) return;
  if (GL.waitingMutationInFlight) return;
  try {
    const snap = await getDocsFromServer(globalWaitingCollectionRef(db, GL.tournamentId));
    const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    const nextWaiting = mergeIncomingGlobalWaiting(rows, GL.globalWaiting);
    GL.globalWaiting = nextWaiting;
    purgeSeatedPeopleFromGlobalWaitingLocal();
    bumpGlobalLayoutDataRevision();
    lastWaitingUiFingerprint = globalWaitingUiFingerprint(nextWaiting);
    updateGlobalLayoutWaitingMeta();
    scheduleGlobalLayoutRealtimeUi({ waiting: true, seatPanel: true });
  } catch (err) {
    noteFirestoreQuotaExceeded(err);
    console.warn("refreshGlobalWaitingFromServer:", err?.code || err);
  }
}

const GLOBAL_SEATS_SERVER_FETCH_MS = 10000;

function globalSeatsCollectionRef() {
  return collection(db, "tournaments", GL.tournamentId, "global_seats");
}

async function fetchGlobalSeatsSnapFromServer() {
  return runFirestoreReadWithRetry(
    () => getDocsFromServer(globalSeatsCollectionRef()),
    { maxAttempts: 2, baseDelayMs: 400 }
  );
}

async function fetchGlobalSeatsSnapFromCache() {
  return getDocs(globalSeatsCollectionRef());
}

async function refreshGlobalSeatsFromServerOnce() {
  if (!GL.tournamentId) return;

  const applySnap = (snap, { fromServer = false } = {}) => {
    if (!snap) return false;
    applyGlobalSeatsFromSnapshot(snap, { value: GL.globalSeats });
    if (fromServer || !snap.metadata?.fromCache) {
      globalSeatsServerSynced = true;
    }
    scheduleGlobalLayoutRealtimeUi({ seats: true, seatPanel: true, waiting: true });
    return true;
  };

  if (!isFirestoreQuotaCoolingDown()) {
    try {
      const snap = await raceFirestoreTimeout(fetchGlobalSeatsSnapFromServer(), GLOBAL_SEATS_SERVER_FETCH_MS);
      if (snap) {
        applySnap(snap, { fromServer: true });
        return;
      }
      console.warn("refreshGlobalSeatsFromServer: server fetch timed out");
    } catch (err) {
      noteFirestoreQuotaExceeded(err);
      console.warn("refreshGlobalSeatsFromServer:", err?.code || err);
    }
  }

  try {
    const cacheSnap = await raceFirestoreTimeout(fetchGlobalSeatsSnapFromCache(), 4000);
    if (cacheSnap && !cacheSnap.empty) {
      applySnap(cacheSnap);
      return;
    }
  } catch (err) {
    console.warn("refreshGlobalSeatsFromServer cache:", err?.code || err);
  }

  if (!globalSeatsServerSynced && !GL.globalSeats.length) {
    showFirestoreStallBanner(
      "좌석 데이터를 불러오지 못했습니다(연결 지연). 연결 새로고침을 눌러 주세요."
    );
  }
}

// 세션 시작·재구독·포그라운드 복귀가 겹치면 같은 컬렉션을 동시에 여러 번 서버에서 읽었다 — 진행 중인 조회에 합류
let waitingServerFetch = null;
let seatsServerFetch = null;
function refreshGlobalWaitingFromServer() {
  if (!waitingServerFetch) {
    waitingServerFetch = refreshGlobalWaitingFromServerOnce().finally(() => {
      waitingServerFetch = null;
    });
  }
  return waitingServerFetch;
}
function refreshGlobalSeatsFromServer() {
  if (!seatsServerFetch) {
    seatsServerFetch = refreshGlobalSeatsFromServerOnce().finally(() => {
      seatsServerFetch = null;
    });
  }
  return seatsServerFetch;
}

export { disposeGlobalLayoutRealtime };

/**
 * 배치확인(일괄)이 끝난 뒤 서버 기준으로 대기·좌석을 다시 맞춘다.
 * 일괄 저장 중엔 실시간 반영을 미뤘다가 끝나면 한 번에 적용하는데, 그때 적용된 게 중간 단계
 * 스냅샷이면 이미 배치된 사람이 대기에 남아 보였다(새로고침해야 사라짐). 마지막 커밋 스냅샷이
 * 늦게 오는 경우까지 잡도록 두 번(직후·조금 뒤) 다시 읽는다.
 */
export function scheduleGlobalLayoutResyncAfterBatch() {
  const run = (attempt = 0) => {
    if (isSeatMutationBusy() || GL.waitingMutationInFlight) {
      if (attempt < 20) setTimeout(() => run(attempt + 1), 300);
      return;
    }
    lastWaitingUiFingerprint = "";
    lastSeatsUiFingerprint = "";
    void refreshGlobalLayoutOpsDataFromServer();
  };
  setTimeout(() => run(), 400);
  setTimeout(() => run(), 2500);
}

/** 세션 시작·캐시 공백 시 서버에서 대기·좌석을 한 번 더 읽음 */
export async function refreshGlobalLayoutOpsDataFromServer() {
  await Promise.all([refreshGlobalWaitingFromServer(), refreshGlobalSeatsFromServer()]);
}

/**
 * 백그라운드 복귀·네트워크 복구 시 좌석·대기를 바로 서버에서 다시 읽음.
 * 대기 중인 재구독 백오프가 있으면 기다리지 않고 즉시 다시 붙인다.
 */
let lastResumeResyncAt = 0;
export function resyncGlobalLayoutOnResume() {
  if (!GL.tournamentId || !auth.currentUser) return;
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  if (realtimeRebindTimer && !isSeatMutationBusy() && !GL.waitingMutationInFlight) {
    bindRealtime();
  }
  const now = Date.now();
  if (now - lastResumeResyncAt < 1000) return;
  lastResumeResyncAt = now;
  if (isSeatMutationBusy() || GL.waitingMutationInFlight) return;
  void refreshGlobalLayoutOpsDataFromServer();
}

/**
 * 실시간 구독(onSnapshot)은 오류가 한 번 나면 Firestore가 그 구독을 영구히 끊는다. 예전엔
 * 다시 붙이는 코드가 없어서, 근무자 폰이 백그라운드에 있다 돌아오며 토큰 갱신 전에 요청이
 * 나가 권한 오류가 나는 등 일시적인 오류 한 번이면 새로고침 전까지 좌석·대기가 안 바뀌거나
 * 비어 보였다. 오류가 나면 잠시 뒤(점점 늘려가며) 구독 전체를 다시 붙인다.
 */
let realtimeRebindTimer = null;
let realtimeRebindAttempts = 0;
const REALTIME_REBIND_MAX_DELAY_MS = 30_000;

function scheduleRealtimeRebind(reason = "") {
  if (realtimeRebindTimer || !GL.tournamentId) return;
  const delay = Math.min(REALTIME_REBIND_MAX_DELAY_MS, 500 * 2 ** realtimeRebindAttempts);
  realtimeRebindAttempts += 1;
  if (realtimeRebindAttempts >= 4) {
    showFirestoreStallBanner("실시간 연결이 끊겼습니다. 연결 새로고침을 눌러 주세요.");
  }
  console.warn(`[global-layout] realtime rebind in ${delay}ms (${reason})`);
  realtimeRebindTimer = setTimeout(() => {
    realtimeRebindTimer = null;
    // 로그아웃 상태면 onAuthStateChanged 쪽이 로그인 화면으로 보낸다.
    if (!auth.currentUser) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      document.addEventListener(
        "visibilitychange",
        () => scheduleRealtimeRebind(reason),
        { once: true }
      );
      realtimeRebindAttempts = Math.max(0, realtimeRebindAttempts - 1);
      return;
    }
    if (isSeatMutationBusy() || GL.waitingMutationInFlight) {
      realtimeRebindAttempts = Math.max(0, realtimeRebindAttempts - 1);
      scheduleRealtimeRebind(reason);
      return;
    }
    bindRealtime();
  }, delay);
}

function onRealtimeWatchError(label, err) {
  logFirestoreWatchError(label, err);
  const code = String(err?.code || "").trim();
  if (code === "already-exists") return;
  scheduleRealtimeRebind(`${label}: ${code || "error"}`);
}

export function bindRealtime() {
  if (realtimeRebindTimer) {
    clearTimeout(realtimeRebindTimer);
    realtimeRebindTimer = null;
  }
  if (!GL.tournamentId) {
    alert("대회 정보가 없습니다.");
    location.replace("./index.html");
    return;
  }

  sessionStorage.setItem("tournamentId", GL.tournamentId);
  disposeGlobalLayoutRealtime();
  GL.seatMutationInFlight = false;
  GL.waitingMutationInFlight = false;
  GL.localMutationUntil = 0;
  GL.pendingWaitingBlockByPerson = new Map();
  GL.attendanceByUid = new Map();
  GL.attendanceFilterReady = false;
  GL.attendanceInactiveUids = new Set();
  GL.attendanceWaiting = [];
  attendanceInactiveSourceDocs = [];
  lastSeatsUiFingerprint = "";
  lastWaitingUiFingerprint = "";
  lastAttendanceUiFingerprint = "";
  seatSnapshotReceived = false;
  globalSeatsServerSynced = false;

  let prevSeats = [];
  const prevSeatsRef = { value: prevSeats };

  // 배치확인 일괄 처리처럼 여러 트랜잭션이 연달아(seatMutationInFlight 켜짐→꺼짐을 반복)
  // 실행되는 동안 도착한 서버 스냅샷을 아래에서 그냥 버리면, 그 사이 실패한 항목의 롤백
  // 등으로 로컬 상태가 실제 서버 상태와 어긋난 채 다음 "진짜" 변경이 있을 때까지(때로는
  // 영영) 고쳐지지 않는 원인이 된다. 버리지 않고 플래그가 풀리는 대로 마지막 스냅샷을
  // 다시 적용한다.
  let pendingSeatSnapshotToApply = null;
  let seatSnapshotRetryTimer = null;
  function retrySeatSnapshotWhenFree() {
    if (seatSnapshotRetryTimer) return;
    seatSnapshotRetryTimer = setTimeout(() => {
      seatSnapshotRetryTimer = null;
      if (!pendingSeatSnapshotToApply) return;
      if (isSeatMutationBusy()) {
        retrySeatSnapshotWhenFree();
        return;
      }
      const snap = pendingSeatSnapshotToApply;
      pendingSeatSnapshotToApply = null;
      applySeatSnapshot(snap);
    }, 300);
  }

  function applySeatSnapshot(snap) {
    if (shouldIgnoreStaleGlobalLayoutSnapshot(snap)) return;
    if (snap.empty && snap.metadata?.fromCache && GL.globalSeats.length > 0) {
      return;
    }
    // 완전히 빈 캐시 스냅샷뿐 아니라, 모바일/PWA가 백그라운드에서 돌아올 때 로컬 캐시가
    // 서버와 아직 덜 맞춰진 상태에서 "일부만 있는" 캐시 스냅샷이 먼저 도착할 수 있다.
    // 이걸 그대로 반영하면 실제로는 멀쩡한 좌석·배치 인원이 잠깐(때로는 다음 실제 변경이
    // 있을 때까지 계속) 화면에서 사라져 보인다 — 서버 기준으로 재확인 후 반영한다.
    if (snap.metadata?.fromCache && GL.globalSeats.length > 0 && !snap.empty) {
      const incomingCount = snap.docs.length;
      const prevCount = GL.globalSeats.length;
      if (incomingCount < prevCount * 0.5) {
        void refreshGlobalSeatsFromServer();
        return;
      }
    }
    const { removedOccupiedSeats, nextSeats, historyGaps } = applyGlobalSeatsFromSnapshot(
      snap,
      prevSeatsRef
    );
    prevSeats = prevSeatsRef.value;

    if (snap?.empty && !GL.globalSeats.length) {
      void refreshGlobalSeatsFromServer();
    }

    // 어떤 경로든 점유자가 바뀌었는데 이력이 누락된 경우, 권한 있는 클라이언트가 보강한다.
    if (
      historyGaps.length &&
      !snap.metadata?.fromCache &&
      !snap.metadata?.hasPendingWrites &&
      canManageGlobalLayoutOps()
    ) {
      void persistSeatHistoryGaps(historyGaps);
    }

    if (
      removedOccupiedSeats.length &&
      !shouldSkipSeatRecoveryNow() &&
      !snap.metadata?.fromCache &&
      !snap.metadata?.hasPendingWrites
    ) {
      scheduleRecoverRemovedSeatPeople(removedOccupiedSeats, nextSeats);
    }
  }

  GL.stopTopicWatch = onSnapshot(
    doc(db, "tournaments", GL.tournamentId),
    (snap) => {
      if (!snap.exists()) return;
      const data = snap.data() || {};
      const next = String(data.topicText || "");
      const nextI18n = data.topicI18n && typeof data.topicI18n === "object" ? data.topicI18n : null;
      if (next === GL.topicText && JSON.stringify(nextI18n) === JSON.stringify(GL.topicI18n || null)) return;
      GL.topicText = next;
      GL.topicI18n = nextI18n;
      renderGlobalLayoutTopicBar();
    },
    (err) => onRealtimeWatchError("topic watch error", err)
  );

  // onSnapshot 첫 스냅샷이 곧 서버 데이터를 전달하고, 캐시가 비면 아래 fallback 이 서버를 읽으므로
  // 여기서 별도 getDocsFromServer 를 또 호출하지 않는다(중복 읽기로 Firestore quota 소모 방지).

  GL.stopSeatWatch = onSnapshot(
    collection(db, "tournaments", GL.tournamentId, "global_seats"),
    (snap) => {
      seatSnapshotReceived = true;
      if (!snap.metadata?.fromCache) realtimeRebindAttempts = 0;
      // addGlobalSeatCore/deleteGlobalSeat/applyGlobalSeatRename(이동 포함)는 하나의 논리적
      // 작업을 위해 순차적으로 여러 번 Firestore에 쓴다(새 문서 생성 → 이전 문서 삭제 →
      // 중복 좌석 정리 등). 이 중간 단계마다 이 좌석 컬렉션 리스너가 다시 트리거되는데,
      // 예전에는 fromCache 스냅샷만 걸러서 "서버에서 온" 중간 단계 스냅샷은 그대로
      // GL.globalSeats를 통째로 덮어썼다 — 작업이 끝나기 전의 불완전한 상태(예: 이전 문서는
      // 지워졌지만 새 문서는 아직 반영 전)가 화면에 그대로 반영되어 수정 중이던 Seat나
      // 다른 Seat 박스가 잠깐(때로는 다음 실제 변경 전까지 계속) 사라져 보이는 원인이었다.
      // 대기 목록 워처(GL.stopWaitingWatch)는 이미 fromCache와 무관하게 통째로 건너뛰므로
      // 그것과 동일하게 맞춘다 — 작업이 끝나면(finally에서 플래그 해제) 다음 스냅샷이
      // 정상적으로 최신 상태를 반영한다.
      if (isSeatMutationBusy()) {
        pendingSeatSnapshotToApply = snap;
        retrySeatSnapshotWhenFree();
        return;
      }
      applySeatSnapshot(snap);
    },
    (err) => {
      seatSnapshotReceived = true;
      // 예전엔 권한 오류면 "Firestore Rules 배포 상태를 확인" 알림을 띄우고 끝이었다 —
      // 근무자 폰에선 대부분 백그라운드 복귀 직후 토큰 갱신 전 일시 오류라, 다시 붙이면 된다.
      onRealtimeWatchError("global seats watch error", err);
    }
  );

  // 배치확인 일괄 처리처럼 여러 트랜잭션이 연달아 실행되는 동안(waitingMutationInFlight/
  // seatMutationInFlight 켜짐) 도착한 "대기 문서 삭제됨" 서버 스냅샷을 그냥 버리면, 실제로는
  // Firestore에서 이미 지워진 대기자가 로컬 GL.globalWaiting에는 영영(다음 실제 변경 전까지)
  // 남아있는 "잔상"의 주 원인이 된다. 버리지 않고 플래그가 풀리는 대로 다시 적용한다.
  let pendingWaitingSnapshotToApply = null;
  let waitingSnapshotRetryTimer = null;
  function retryWaitingSnapshotWhenFree() {
    if (waitingSnapshotRetryTimer) return;
    waitingSnapshotRetryTimer = setTimeout(() => {
      waitingSnapshotRetryTimer = null;
      if (!pendingWaitingSnapshotToApply) return;
      if (GL.waitingMutationInFlight || isSeatMutationBusy()) {
        retryWaitingSnapshotWhenFree();
        return;
      }
      const snap = pendingWaitingSnapshotToApply;
      pendingWaitingSnapshotToApply = null;
      applyWaitingSnapshot(snap);
    }, 300);
  }

  function applyWaitingSnapshot(snap) {
      const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      const nextWaiting = mergeIncomingGlobalWaiting(rows, GL.globalWaiting);
      const nextFp = globalWaitingUiFingerprint(nextWaiting);

      GL.globalWaiting = nextWaiting;
      const purgedSeatedWaiting = purgeSeatedPeopleFromGlobalWaitingLocal();
      rebuildGlobalLayoutAttendanceInactiveUids();

      if (nextFp === lastWaitingUiFingerprint && !purgedSeatedWaiting) {
        updateGlobalLayoutWaitingMeta();
        if (GL.attendanceFilterReady) {
          scheduleHealMissingWaitingFromAttendance();
        }
        if (snap.metadata?.fromCache && !nextWaiting.length) {
          void refreshGlobalWaitingFromServer();
        }
        return;
      }

      lastWaitingUiFingerprint = nextFp;
      bumpGlobalLayoutDataRevision();
      updateGlobalLayoutWaitingMeta();
      scheduleGlobalLayoutRealtimeUi({ waiting: true, seatPanel: true });
      if (GL.attendanceFilterReady) {
        scheduleHealMissingWaitingFromAttendance();
      }

      if (snap.metadata?.fromCache && !nextWaiting.length) {
        void refreshGlobalWaitingFromServer();
      }
  }

  GL.stopWaitingWatch = onSnapshot(
    globalWaitingCollectionRef(db, GL.tournamentId),
    (snap) => {
      if (shouldIgnoreStaleGlobalLayoutSnapshot(snap)) return;
      if (GL.waitingMutationInFlight || isSeatMutationBusy()) {
        pendingWaitingSnapshotToApply = snap;
        retryWaitingSnapshotWhenFree();
        return;
      }
      applyWaitingSnapshot(snap);
    },
    (err) => {
      onRealtimeWatchError("global waiting watch error", err);
      void refreshGlobalWaitingFromServer();
    }
  );

  GL.stopOperatorPicksWatch = onSnapshot(
    operatorPicksDocRef(db, GL.tournamentId),
    (snap) => {
      applyOperatorPicksFromDoc(snap.exists() ? snap.data() || {} : {}, snap.metadata || {});
    },
    (err) => {
      logFirestoreWatchError("operator picks watch error", err);
    }
  );

  // 화면 표시 설정(모바일 TV · TV 바로 보이기)
  GL.stopDisplaySettingsWatch?.();
  GL.stopDisplaySettingsWatch = watchDisplaySettings(GL.tournamentId);

  // 밀어내기 교대(로테이션 체인) 설정
  GL.stopRotationChainWatch?.();
  GL.stopRotationChainWatch = watchRotationChains(GL.tournamentId, () => {
    invalidateWaitingPanelFingerprint();
    scheduleChainGroupsRender();
    scheduleGlobalLayoutRealtimeUi({ seats: true, seatPanel: true, waiting: true });
  });

  // 딜러 게임 태그 (카드별 게임 · 딜러별 가능 게임)
  GL.stopDealerGamesWatch?.();
  GL.stopDealerGamesWatch = watchDealerGames(GL.tournamentId, () => {
    invalidateWaitingPanelFingerprint();
    scheduleGlobalLayoutRealtimeUi({ seats: true, seatPanel: true, waiting: true });
  });

  // 서버 연결 끊김 표시
  GL.stopConnectionWatch?.();
  GL.stopConnectionWatch = watchConnectionStatus(GL.tournamentId);

  // 다른 관리자의 "배치확인" 전 임시 배치 표시
  GL.stopOperatorStagedWatch = watchRemoteStagedSeats(GL.tournamentId, () => {
    invalidateWaitingPanelFingerprint();
    scheduleGlobalLayoutRealtimeUi({ seats: true, seatPanel: true, waiting: true });
  });

  GL.stopAttendanceWatch = onSnapshot(
    dealerAttendanceQueryForTournament(GL.tournamentId),
    applyDealerAttendanceSnap,
    (err) => {
      onRealtimeWatchError("dealer attendance watch error", err);
      if (!GL.attendanceWaiting.length) {
        GL.attendanceFilterReady = true;
      }
      bumpGlobalLayoutDataRevision();
      scheduleGlobalLayoutRealtimeUi({ waiting: true, metaOnly: true });
    }
  );

  void refreshGlobalSeatsFromServer();
}
