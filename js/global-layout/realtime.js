import { db, auth } from "../firebase.js";
import {
  collection,
  doc,
  getDocs,
  getDocsFromServer,
  onSnapshot
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { dealerAttendanceQueryForTournament } from "../shared/dealer-attendance-query.js";
import { GL } from "./state.js";
import { updateGlobalLayoutWaitingMeta } from "./meta-ui.js";
import { applyOperatorPicksFromDoc } from "./waiting-picks.js";
import { isEmptyPerson, dedupeGlobalSeats, normalizeGlobalSeatFromFirestore } from "./utils.js";
import { bumpGlobalLayoutDataRevision, scheduleGlobalLayoutRealtimeUi } from "./realtime-ui.js";
import { shouldIgnoreStaleGlobalLayoutSnapshot, shouldSkipSeatRecoveryNow } from "./layout-mutation-guard.js";
import { layoutIsMobile } from "../layout/layout-main-route-env.js";
import {
  maybeShowOptimisticSeatAlertFromSeats,
  triggerOptimisticMobileSeatAssignedAlert
} from "../shared/optimistic-seat-assigned-notify.js";
import { buildSeatAssignedTargetUrl, SEAT_SWAP_REVEAL_DELAY_MS } from "../shared/seat-notification-push.js";
import { isFirestoreQuotaCoolingDown, noteFirestoreQuotaExceeded } from "../shared/firestore-quota-guard.js";
import { runFirestoreReadWithRetry } from "../shared/firestore-read-retry.js";
import { raceFirestoreTimeout } from "../shared/load-user-profile.js";
import { showFirestoreStallBanner } from "../shared/firestore-stall-recovery.js";
import { writeGlobalSeatsCache } from "./global-seats-session-cache.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import {
  isPersonSeatedInGlobalSeats,
  globalWaitingCollectionRef,
  operatorPicksDocRef
} from "../shared/tournament-waiting-queue.js";
import { invalidateWaitingPanelFingerprint } from "./panel-ui.js";
import { watchRemoteStagedSeats } from "./remote-staged-seats.js";
import { watchRotationChains } from "./rotation-chain.js";
import { scheduleChainGroupsRender } from "./chain-groups.js";
import { watchDealerGames } from "./dealer-games.js";
import { watchConnectionStatus } from "./connection-status.js";
import { watchDisplaySettings } from "./display-settings.js";
import { mergeIncomingGlobalWaiting } from "./waiting.js";
import { renderGlobalLayoutTopicBar } from "./topic-bar.js";
import { writeTopicCache } from "../shared/topic-cache.js";
import { detectSeatHistoryGaps, persistSeatHistoryGaps } from "./realtime-seat-history-gaps.js";
import { mergeGlobalSeatsFromSnapshot } from "./realtime-seat-merge.js";
import { recoverRemovedSeatPeopleToWaiting } from "./realtime-waiting-recover.js";
import { globalSeatsUiFingerprint, globalWaitingUiFingerprint } from "./realtime-fingerprints.js";
import {
  resetAttendanceRealtimeState,
  clearAttendanceHealTimers,
  rebuildGlobalLayoutAttendanceInactiveUids,
  applyDealerAttendanceSnap,
  scheduleHealMissingWaitingFromAttendance
} from "./realtime-attendance.js";

// 예전 import 경로 유지
export { scheduleHealMissingWaitingFromAttendance } from "./realtime-attendance.js";

let seatRecoverDebounceTimer = null;
/** 좌석 관련 쓰기가 진행 중인지 — 개별 트랜잭션(seatMutationInFlight) 또는 배치확인
 * 일괄 처리 전체(batchSeatMutationDepth) 어느 쪽이든 진행 중이면 실시간 스냅샷을
 * 미루고 재시도 큐로 보낸다(개별 좌석이 하나씩 뚝뚝 반영되는 것 방지). */
function isSeatMutationBusy() {
  return GL.seatMutationInFlight === true || (GL.batchSeatMutationDepth || 0) > 0;
}

let lastSeatsUiFingerprint = "";
let lastWaitingUiFingerprint = "";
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

export function disposeGlobalLayoutRealtime() {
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
  clearAttendanceHealTimers();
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

/**
 * Seat 에 앉아 있어 화면 대기 목록에서 뺀 줄. 서버 대기 목록은 그대로라 새 스냅샷이 오지 않으므로,
 * 그 사람이 Seat 에서 나오면 직접 다시 읽어야 대기·근무 전 탭에 나타난다 (2027-01-02).
 */
let hiddenSeatedWaitingRows = [];
let hiddenWaitingRestoreTimer = null;
function restoreHiddenWaitingWhenUnseated() {
  if (hiddenWaitingRestoreTimer) return;
  if (!hiddenSeatedWaitingRows.some((w) => !isPersonSeatedInGlobalSeats(GL.globalSeats, w))) return;
  // 좌석과 대기가 같이 바뀐 경우엔 곧 오는 대기 스냅샷이 목록을 비워 다시 읽지 않는다
  hiddenWaitingRestoreTimer = setTimeout(() => {
    hiddenWaitingRestoreTimer = null;
    if (GL.waitingMutationInFlight || isSeatMutationBusy()) {
      restoreHiddenWaitingWhenUnseated();
      return;
    }
    if (hiddenSeatedWaitingRows.some((w) => !isPersonSeatedInGlobalSeats(GL.globalSeats, w))) {
      void refreshGlobalWaitingFromServer();
    }
  }, 500);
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
  hiddenSeatedWaitingRows.push(...GL.globalWaiting.filter((w) => !next.includes(w)));
  GL.globalWaiting = next;
  GL._waitingListCache = null;
  GL._waitingListCacheRev = -1;
  invalidateWaitingPanelFingerprint();
  return true;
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
  const mergedBySeatId = new Map(
    mergedSeats.map((s) => [String(s?.seatId || "").trim(), s])
  );
  // "사라진 사람" 판단은 합친 결과(mergedSeats) 기준 — 서버 스냅샷(nextSeats)만 보면, 여러 명을 한꺼번에
  // 배치(교대 추천·배치확인)하는 동안 아직 저장 안 된 Seat 이 늦게 온 스냅샷에서 비어 보여, 방금 앉힌
  // 사람을 "Seat 에서 사라졌다"며 대기로 되살려 Seat·대기에 중복으로 남았다 (2026-12-16).
  // 합칠 때 방금 앉힌 로컬 Seat 을 지켰다면 사라진 게 아니다.
  const removedOccupiedSeats = prevSeatsRef.value.filter((s) => {
    const sid = String(s?.seatId || "").trim();
    if (!sid || !nextSeatIds.has(sid)) return false;
    const next = mergedBySeatId.get(sid);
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
  GL.globalSeatsSnapshotSeen = true;
  const purgedSeatedWaiting = purgeSeatedPeopleFromGlobalWaitingLocal();
  restoreHiddenWaitingWhenUnseated();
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
    hiddenSeatedWaitingRows = [];
    GL.globalWaitingServerSynced = true;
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
let waitingConfirmTimer = 0;
function ensureGlobalWaitingServerConfirmed() {
  if (GL.globalWaitingServerSynced || waitingConfirmTimer) return;
  void refreshGlobalWaitingFromServer();
  waitingConfirmTimer = setTimeout(() => {
    waitingConfirmTimer = 0;
    ensureGlobalWaitingServerConfirmed();
  }, 5000);
}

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
export let lastResumeResyncAt = 0;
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
  resetAttendanceRealtimeState();
  lastSeatsUiFingerprint = "";
  lastWaitingUiFingerprint = "";
  hiddenSeatedWaitingRows = [];
  clearTimeout(hiddenWaitingRestoreTimer);
  hiddenWaitingRestoreTimer = null;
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
    const { removedOccupiedSeats, historyGaps } = applyGlobalSeatsFromSnapshot(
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
      scheduleRecoverRemovedSeatPeople(removedOccupiedSeats, GL.globalSeats);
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
      writeTopicCache(GL.tournamentId, next, nextI18n);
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
      // 바로 적용하는 이 스냅샷이 최신이다 — 미뤄 둔 예전 스냅샷이 남아 있으면 버린다
      // (안 버리면 잠시 뒤 재시도 타이머가 예전 상태로 다시 덮어쓴다)
      pendingSeatSnapshotToApply = null;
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
      if (snap.metadata?.fromCache !== true) GL.globalWaitingServerSynced = true;
      // 서버 확인 전 기기 캐시 결과 — 이 기기 캐시엔 본인 대기 행만 있는 경우가 있다(출근 때 본인 행만 조회).
      // 서버 내용이 캐시와 같으면 Firestore 가 새 스냅샷을 안 주므로, 확인될 때까지 직접 서버에서 읽는다.
      // (TV 는 확인 전 "나 혼자"인 목록을 보여 주지 않는다 — tv-mode.js)
      else ensureGlobalWaitingServerConfirmed();
      const nextWaiting = mergeIncomingGlobalWaiting(rows, GL.globalWaiting);
      const nextFp = globalWaitingUiFingerprint(nextWaiting);

      GL.globalWaiting = nextWaiting;
      hiddenSeatedWaitingRows = [];
      GL.globalWaitingSnapshotSeen = true;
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
      // 바로 적용하는 이 스냅샷이 최신이다 — 미뤄 둔 예전 스냅샷이 남아 있으면 버린다.
      // (안 버리면 0.3초 뒤 재시도 타이머가 예전 상태로 덮어써, 방금 푼 BLOCK 이 다시 켜진 채
      //  서버가 더 바뀌기 전까지 그대로 남았다 — 2026-12-15 테스트 환경에서 재현)
      pendingWaitingSnapshotToApply = null;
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
