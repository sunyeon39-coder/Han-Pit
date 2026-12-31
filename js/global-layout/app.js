import { syncTestRevealBadge } from "./test-reveal-mode.js";
import { maybeOpenTvModeFromUrl, syncMobileTvEntry, openTvModeAtBoot } from "./tv-mode.js";
import { bindMyDealerCallWatch } from "../shared/dealer-call.js";
import { auth, db } from "../firebase.js";
import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";
import { GL, initGlFromUrl, initGlDomRefs } from "./state.js";
import { isGlobalWaitingWriteInFlight } from "./global-waiting-write-lock.js";
import { setAuthLaunchHint, leaveForLoginAfterSignedOut } from "../shared/auth-launch-hint.js";

// 배포 직후 자동 새로고침 — "배치확인" 대기(이 세션 메모리에만 있음)나 저장 중인 쓰기가 있을 때만 미룬다.
// TV 화면은 예전엔 최대 30분 미뤘지만(로딩 화면으로 튕김, 2026-12-12) 근무자 PWA 에 수정이 늦게 들어가
// 바로 적용하기로 했다 (2026-12-23).
window.hanPitAutoReloadBlocked = () =>
  GL.pendingSeatAssignments.size > 0 ||
  GL.seatMutationInFlight ||
  GL.waitingMutationInFlight ||
  isGlobalWaitingWriteInFlight();
// QR 착석 확인 — 배치 알림 창의「QR 찍기」(layout/seat-notify-controller.js)가 쓴다
window.hanPitSeatQrAvailable = () => getDisplaySettings().seatCheckAt > 0;
window.hanPitOpenSeatQrScanner = () => openSeatQrScanner();
import { resolveLayoutAccentColor } from "../shared/layout-operator-colors.js";
import { clearMyWaitingPick, pruneOperatorPicksWithoutOps, refreshOperatorPicksFromServer } from "./waiting-picks.js";
import { layoutIsMobile, ALERT_VOLUME, SOUND_ENABLED_KEY } from "../layout/layout-main-route-env.js";
import { createLayoutSeatNotifyController } from "../layout/seat-notify-controller.js";
import { layoutAcknowledgeMyNotification } from "../layout/layout-main-remote.js";
import {
  maybeShowOptimisticSeatAlertFromSeats,
  registerOptimisticSeatAssignedAlertHandler
} from "../shared/optimistic-seat-assigned-notify.js";
import { buildSeatAssignedTargetUrl, SEAT_SWAP_REVEAL_DELAY_MS } from "../shared/seat-notification-push.js";
import {
  FCM_VAPID_KEY as VAPID_KEY,
  alertFcmRegistrationResult,
  bootstrapAppPush,
  ensureForegroundFcmBadgeListener,
  registerFcmWebPushAndSave,
  syncPushOfferButton
} from "../shared/fcm-web-push.js";
import {
  updateCanvasSeatTimerClasses,
  updateSeatPanelTimers,
  renderSeats,
  renderSeatPanel,
  renderWaiting,
  updateWaitingTimersInPanel,
  setPanelOpen,
  isTypingInPanel
} from "./panel-ui.js";
import { getCurrentTournamentWaiting } from "./waiting.js";
import { updateGlobalMetaToolbar } from "./toolbar.js";
import { restoreGlobalUndoStackFromSession } from "./undo-stack.js";
import {
  bindRealtime,
  disposeGlobalLayoutRealtime,
  hasGlobalSeatsServerSynced,
  refreshGlobalLayoutOpsDataFromServer,
  resyncGlobalLayoutOnResume,
  scheduleHealMissingWaitingFromAttendance
} from "./realtime.js";
import { armFirestoreStallWatchdog, hideFirestoreStallBanner, showFirestoreStallBanner } from "../shared/firestore-stall-recovery.js";
import { readGlobalSeatsBootCache } from "./global-seats-session-cache.js";
import { readIndexGlobalWaitingCache } from "../index/index-ops-session-cache.js";
import { bindGlobalLayoutEventHandlers, syncGlobalLayoutMobileChrome } from "./ui-events.js";
import {
  initGlobalLayoutZoomBarDom,
  wireGlobalLayoutZoomBarOnce
} from "./canvas-viewport.js";
import { initGlobalLayoutTopicBarDom, renderGlobalLayoutTopicBar, seedGlobalLayoutTopicBarFromCache } from "./topic-bar.js";
import { initSeatAlerts } from "../shared/seat-alert.js";
import { bindAppBadgeClearOnForeground } from "../shared/app-badge-sync.js";
import { normalizeAndPersistUserRole } from "../login/user-sync.js";
import {
  ensureDocumentShellBackground,
  instantDismissAllBootLoaders,
  markPageBootLoaded
} from "../shared/page-boot-shell.js";
import { isSameAuthSession } from "../shared/auth-session-guard.js";
import {
  readBootUserProfile,
  readLoginProfileCache,
  writeLoginProfileCache
} from "../shared/login-profile-cache.js";
import {
  bindMyUserProfileRealtime,
  disposeMyUserProfileRealtime,
  seedMyUserProfileCache
} from "../shared/bind-my-user-profile-realtime.js";
import {
  loadUserProfileForTournamentOps,
  raceFirestoreTimeout
} from "../shared/load-user-profile.js";
import { canShowTournamentOpsUi } from "../shared/tournament-ops-access.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import { updateShiftRevealBanner } from "./shift-reveal-banner.js";
import { updateSwapStallBanner } from "./swap-stall-banner.js";
import { watchOpsNote } from "./ops-note.js";
import { watchSeatChecks } from "./seat-check.js";
import { syncSeatQrButton } from "./seat-qr-modal.js";
import { openSeatQrScanner } from "../shared/seat-qr-scanner.js";
import { getDisplaySettings } from "./display-settings.js";
import { isSystemAdminEmail } from "../shared/auth-helpers.js";
import {
  globalLayoutTournamentMeta,
  loadGlobalLayoutTournamentMeta
} from "./tournament-meta.js";

let globalLayoutMobileSeatNotify = null;
let globalLayoutSessionUid = "";
let globalLayoutSessionStarted = false;
let globalLayoutOpsRefreshInflight = null;

// 화면 폭과 관계없이 켠다 — 태블릿·가로 화면처럼 "모바일" 폭이 아니면 근무자에게 배치 알림 창이 안 떴다.
// 알림은 본인 uid 문서(layout_notifications/{uid})만 보므로 관리자 PC 에는 사실상 뜨지 않는다.
function ensureGlobalLayoutMobileSeatNotify(user) {
  if (!user?.uid) return null;
  if (!globalLayoutMobileSeatNotify) {
    globalLayoutMobileSeatNotify = createLayoutSeatNotifyController({
      soundEnabledKey: SOUND_ENABLED_KEY,
      alertVolume: ALERT_VOLUME,
      vapidKey: VAPID_KEY,
      getCurrentUser: () => GL.currentUser || user,
      acknowledgeNotification: () => layoutAcknowledgeMyNotification(GL.currentUser || user)
    });
    registerOptimisticSeatAssignedAlertHandler((payload) =>
      globalLayoutMobileSeatNotify.showOptimisticSeatAssignedAlert(payload)
    );
  }
  globalLayoutMobileSeatNotify.bindMyNotificationWatch();
  return globalLayoutMobileSeatNotify;
}

function checkGlobalLayoutOptimisticSeatAlert() {
  if (!layoutIsMobile()) return;
  const user = GL.currentUser;
  if (!user?.uid) return;
  maybeShowOptimisticSeatAlertFromSeats(GL.globalSeats, {
    user,
    profile: GL.userProfile,
    buildTargetUrl: (eventId, boxId) => buildSeatAssignedTargetUrl(GL.tournamentId, eventId, boxId),
    showAlert: (payload) =>
      globalLayoutMobileSeatNotify?.showOptimisticSeatAssignedAlert?.(payload) ?? false,
    revealDelayMs: SEAT_SWAP_REVEAL_DELAY_MS
  });
}

function bindGlobalLayoutPushUiOnce() {
  const btn = GL.enablePushBtn;
  if (!btn || btn.dataset.glPushBound === "1") return;
  btn.dataset.glPushBound = "1";
  btn.addEventListener("click", async () => {
    const u = auth.currentUser;
    if (!u?.uid) {
      alert("로그인을 확인하는 중입니다. 잠시 후 다시 눌러 주세요.");
      return;
    }
    const r = await registerFcmWebPushAndSave(u.uid);
    alertFcmRegistrationResult(r);
    syncPushOfferButton(btn, u.uid);
  });
  // TV 의 「알림 켜기」 안내로 켠 경우에도 상단 버튼 상태를 맞춘다 (js/shared/push-nudge.js)
  window.addEventListener("hanpit:push-permission-changed", () => {
    const u = auth.currentUser;
    if (u?.uid) syncPushOfferButton(btn, u.uid);
  });
}

const GL_OPS_HINT_PREFIX = "hanpit_gl_ops_hint_v1_";

/** 다음 진입 시 global-layout.html 인라인 스크립트가 첫 페인트부터 관리자 레이아웃을 쓰도록 */
function writeGlobalLayoutOpsHint(canOps) {
  if (!GL.tournamentId) return;
  try {
    if (canOps) localStorage.setItem(GL_OPS_HINT_PREFIX + GL.tournamentId, "1");
    else localStorage.removeItem(GL_OPS_HINT_PREFIX + GL.tournamentId);
  } catch {
    /* ignore */
  }
}

function readGlobalLayoutOpsHint() {
  if (!GL.tournamentId) return false;
  try {
    return localStorage.getItem(GL_OPS_HINT_PREFIX + GL.tournamentId) === "1";
  } catch {
    return false;
  }
}

export function startGlobalLayoutApp() {
  ensureDocumentShellBackground();
  initGlFromUrl();
  initGlDomRefs();
  // index.html 등 다른 페이지로 이동했다 되돌아와도(뒤로가기 포함) 되돌리기 기록이
  // 남아있도록 sessionStorage 에 저장된 undo/redo 스택을 복원한다.
  restoreGlobalUndoStackFromSession();
  // TV 화면이 첫 그리기부터 TOPIC·좌석·대기를 같이 그리도록, TV 를 열기 전에 마지막 값들을 채워 둔다
  // (나중에 채우면 TOPIC·칸 너비가 바뀌며 화면이 움직인다). 이후 realtime 이 최신값으로 교체.
  seedGlobalLayoutTopicBarFromCache();
  const bootCache = readGlobalSeatsBootCache(GL.tournamentId);
  // 좌표 없는 캐시(예전 index 화면이 저장한 것)로 그리면 좌석이 왼쪽 위 한 줄로 보였다가 제자리로 튄다 —
  // 모든 좌석에 x·y 가 있을 때만 쓴다
  const cachedSeats = bootCache?.every((s) => Number.isFinite(Number(s?.x)) && Number.isFinite(Number(s?.y)) && s?.x !== "" && s?.y !== "" && s?.x != null && s?.y != null)
    ? bootCache
    : null;
  if (cachedSeats?.length) GL.globalSeats = cachedSeats;
  const cachedWaiting = readIndexGlobalWaitingCache(GL.tournamentId);
  if (cachedWaiting?.length) GL.globalWaiting = cachedWaiting;
  // 휴대폰이거나 관리자로 확인된 적 없는 기기(근무자)는 권한 확인을 기다리지 않고 바로 TV —
  // 새로고침 때 이전 화면이 잠깐 보였다가 TV 로 바뀌지 않게. PC 관리자로 확인되면 syncMobileTvEntry 가 닫는다.
  if (layoutIsMobile() || !readGlobalLayoutOpsHint()) openTvModeAtBoot();
  instantDismissAllBootLoaders();
  markPageBootLoaded(GL.app);
  // 진입 즉시 마지막으로 본 좌석을 캔버스에 그려 반응성을 높인다(이후 realtime 이 최신값으로 교체).
  if (readGlobalLayoutOpsHint()) {
    document.body.classList.remove("gl-view-only");
    setPanelOpen(!layoutIsMobile());
  }
  if (cachedSeats?.length) renderSeats(cachedSeats);
  else renderSeats([]);
  initGlobalLayoutZoomBarDom();
  wireGlobalLayoutZoomBarOnce();
  initGlobalLayoutTopicBarDom();
  bindGlobalLayoutPushUiOnce();
  bindGlobalLayoutEventHandlers();
  maybeOpenTvModeFromUrl();
  syncMobileTvEntry();
  syncTestRevealBadge();
  const flushAppBadgeIfVisible = bindAppBadgeClearOnForeground(db, auth);
  void ensureForegroundFcmBadgeListener();

  function refreshGlobalLayoutAdminUi() {
    syncGlobalLayoutMobileChrome();
    const wasMobile = layoutIsMobile();
    document.body.classList.toggle("gl-view-only", !canManageGlobalLayoutOps());
    // 폴더블·태블릿은 운영 권한 여부에 따라 목록형 ↔ 캔버스가 바뀐다
    if (layoutIsMobile() !== wasMobile) {
      GL.mobileSheet?.classList.remove("open");
      setPanelOpen(!layoutIsMobile());
    }
    renderSeats(GL.globalSeats);
    renderWaiting(getCurrentTournamentWaiting());
    renderSeatPanel();
    updateGlobalMetaToolbar();
    syncMobileTvEntry();
    checkGlobalLayoutOptimisticSeatAlert();
    updateShiftRevealBanner();
    updateSwapStallBanner();
    scheduleHealMissingWaitingFromAttendance();
  }

  function syncGlobalLayoutOpsFromProfile(user = GL.currentUser, meta = {}) {
    if (!user) return GL.isAdminUser === true;
    GL.userProfile = GL.userProfile || {};
    const rawCanOps = canShowTournamentOpsUi(
      user.email,
      GL.userProfile,
      GL.tournamentId,
      globalLayoutTournamentMeta(),
      user.uid
    );
    const wasAdmin = GL.isAdminUser === true;
    // 세션 중 이미 서버로 한 번 확인된 ops 권한은, 백그라운드 재확인이 캐시 지연·경쟁
    // 등으로 일시적으로 false가 나와도 곧바로 뺏지 않는다 — 안 그러면 대기자를 막
    // 선택한 순간에 뒤에서 도는 재확인 때문에 선택이 풀리는 등 조작 중간에 UI가
    // 끊기는 현상이 생긴다(대기자 선택 클릭이 곧바로 풀리던 원인).
    const protectedFromDemotion = wasAdmin && globalLayoutSessionStarted && GL.opsServerVerified;
    const canOps = rawCanOps || protectedFromDemotion;
    GL.isAdminUser = canOps;
    writeGlobalLayoutOpsHint(canOps);
    GL.layoutAccentColor = resolveLayoutAccentColor(
      GL.userProfile,
      user.uid || "",
      user.email || ""
    );
    if (wasAdmin && !canOps) {
      GL.selectedWaitingId = "";
      void clearMyWaitingPick();
    }
    if (!canOps) {
      const myUid = String(user?.uid || "").trim();
      if (myUid && GL.operatorPicks?.[myUid]) {
        const next = { ...(GL.operatorPicks || {}) };
        delete next[myUid];
        GL.operatorPicks = next;
      }
    }
    return canOps;
  }

  async function ensureGlobalLayoutOpsChrome(user = GL.currentUser) {
    if (!user?.uid) return false;
    if (isSystemAdminEmail(user.email || "")) {
      const canOps = syncGlobalLayoutOpsFromProfile(user);
      if (canOps) GL.opsServerVerified = true;
      return canOps;
    }

    await loadGlobalLayoutTournamentMeta();
    const tournamentMeta = globalLayoutTournamentMeta();

    const cachedProfile = readLoginProfileCache(user.uid);
    if (cachedProfile) {
      GL.userProfile = cachedProfile;
      seedMyUserProfileCache(cachedProfile);
      if (syncGlobalLayoutOpsFromProfile(user)) {
        GL.opsServerVerified = true;
        return true;
      }
    }

    const bootProfile = readBootUserProfile(user, GL.userProfile || {});
    GL.userProfile = bootProfile;
    seedMyUserProfileCache(bootProfile);
    if (syncGlobalLayoutOpsFromProfile(user)) {
      GL.opsServerVerified = true;
      return true;
    }

    let profile = await raceFirestoreTimeout(
      loadUserProfileForTournamentOps(user.uid, user.email || "", GL.tournamentId, {
        preferCacheFirst: true,
        tournamentMeta
      }),
      8000
    );
    if (profile) {
      GL.userProfile = profile;
      seedMyUserProfileCache(profile);
      writeLoginProfileCache(user.uid, profile);
    }
    if (syncGlobalLayoutOpsFromProfile(user)) {
      GL.opsServerVerified = true;
      return true;
    }

    profile = await raceFirestoreTimeout(
      loadUserProfileForTournamentOps(user.uid, user.email || "", GL.tournamentId, {
        preferCacheFirst: false,
        tournamentMeta
      }),
      8000
    );
    if (profile) {
      GL.userProfile = profile;
      seedMyUserProfileCache(profile);
      writeLoginProfileCache(user.uid, profile);
    }
    const canOps = syncGlobalLayoutOpsFromProfile(user);
    if (canOps) GL.opsServerVerified = true;
    return canOps;
  }

  function refreshGlobalLayoutOpsProfileBackground(user = GL.currentUser) {
    if (!user?.uid || globalLayoutOpsRefreshInflight) return globalLayoutOpsRefreshInflight;
    globalLayoutOpsRefreshInflight = loadUserProfileForTournamentOps(
      user.uid,
      user.email || "",
      GL.tournamentId,
      { preferCacheFirst: false, tournamentMeta: globalLayoutTournamentMeta() }
    )
      .then((fresh) => {
        if (!fresh || globalLayoutSessionUid !== user.uid) return null;
        GL.userProfile = fresh;
        writeLoginProfileCache(user.uid, fresh);
        if (!syncGlobalLayoutOpsFromProfile(user, { fromCache: false })) {
          if (globalLayoutSessionStarted && GL.opsServerVerified) return null;
          applyGlobalLayoutOpsPermissions(user, { fromCache: false });
          return null;
        }
        applyGlobalLayoutOpsPermissions(user, { fromCache: false });
        if (!GL.isAdminUser) return null;
        return normalizeAndPersistUserRole(user.uid, GL.userProfile, user.email || "");
      })
      .then((profile) => {
        if (!profile || globalLayoutSessionUid !== user.uid) return;
        GL.userProfile = profile;
        writeLoginProfileCache(user.uid, profile);
        applyGlobalLayoutOpsPermissions(user, { fromCache: false });
      })
      .catch((err) => {
        console.warn("global-layout ops profile refresh:", err?.code || err);
      })
      .finally(() => {
        globalLayoutOpsRefreshInflight = null;
      });
    return globalLayoutOpsRefreshInflight;
  }

  function applyGlobalLayoutOpsPermissions(user, meta = {}) {
    const canOps = syncGlobalLayoutOpsFromProfile(user, meta);
    // 권한 확인 끝 — 이때부터 근무자 기본 TV 화면을 연다(tv-mode.js syncMobileTvEntry)
    GL.opsResolved = true;

    if (!canOps) {
      refreshGlobalLayoutAdminUi();
      if (globalLayoutSessionStarted) {
        console.warn("[global-layout] ops deny during session — keeping layout visible");
        return;
      }
      if (meta.fromCache) return;
      GL.opsServerVerified = false;
      alert("운영 권한이 없습니다. 허브에서 대회 접근을 확인해 주세요.");
      location.replace("./index.html");
      return;
    }

    GL.opsServerVerified = true;
    refreshGlobalLayoutAdminUi();
  }

  function startGlobalLayoutSession(user) {
    if (globalLayoutSessionStarted) {
      refreshGlobalLayoutAdminUi();
      return;
    }
    globalLayoutSessionStarted = true;

    if (!GL.tournamentId) {
      alert("대회 정보가 없습니다. 인덱스에서 대회를 선택한 뒤 다시 열어 주세요.");
      location.replace("./index.html");
      return;
    }

    bindMyUserProfileRealtime(user.uid, {
      email: user.email || "",
      onProfileChange: (profile, meta) => {
        GL.userProfile = profile;
        applyGlobalLayoutOpsPermissions(user, meta);
      }
    });
    // 대회 문서에 topicText 가 실제로 있을 때만 덮어쓴다 — 없는 값으로 덮으면 캐시로 띄운 TOPIC 이 깜빡 사라짐
    if (GL.currentTournament && "topicText" in GL.currentTournament) {
      GL.topicText = String(GL.currentTournament.topicText || "");
      GL.topicI18n = GL.currentTournament.topicI18n || null;
    }
    renderGlobalLayoutTopicBar();
    syncGlobalLayoutMobileChrome();
    if (GL.urlEventId && GL.urlBoxId) {
      sessionStorage.setItem("eventId", GL.urlEventId);
      sessionStorage.setItem("boxId", GL.urlBoxId);
    }
    syncPushOfferButton(GL.enablePushBtn, user.uid);
    void bootstrapAppPush(user.uid);
    flushAppBadgeIfVisible();
    ensureGlobalLayoutMobileSeatNotify(user);
    bindMyDealerCallWatch(user);

    setPanelOpen(!layoutIsMobile());
    bindRealtime();
    initSeatAlerts({
      db,
      tournamentId: GL.tournamentId,
      getUid: () => auth.currentUser?.uid || GL.currentUser?.uid || "",
      canManage: canManageGlobalLayoutOps,
      isDragging: () => !!GL.dragState,
      onLocalToggle: () => {
        GL.dragState = null;
        GL.lastSeatTapId = "";
        GL.lastSeatTapAt = 0;
        GL.suppressSeatClickUntil = Date.now() + 800;
      }
    });
    void refreshGlobalLayoutOpsDataFromServer().then(() => refreshGlobalLayoutAdminUi());
    armFirestoreStallWatchdog({
      timeoutMs: 8000,
      dataReady: () => hasGlobalSeatsServerSynced(),
      onStall: () =>
        showFirestoreStallBanner(
          "좌석 데이터를 불러오지 못했습니다(연결 지연). 연결 새로고침을 눌러 주세요."
        )
    });
    void refreshOperatorPicksFromServer()
      .then(() => pruneOperatorPicksWithoutOps())
      .then(() => refreshGlobalLayoutAdminUi());
    markPageBootLoaded(GL.app);
    refreshGlobalLayoutAdminUi();

    startGlobalLayoutTimer();
  }

  function startGlobalLayoutTimer() {
    if (GL.timerHandle) clearInterval(GL.timerHandle);
    GL.timerHandle = setInterval(() => {
      if (document.visibilityState === "hidden") return;
      updateShiftRevealBanner();
      updateSwapStallBanner();
      watchOpsNote(); // 관리자일 때만, 이미 구독 중이면 아무것도 안 함
      watchSeatChecks(); // QR 착석 확인 — 관리자 + 기능 켜짐일 때만, 이미 구독 중이면 아무것도 안 함
      syncSeatQrButton(); // 헤더 「QR」 — 관리자에게만
      if (isTypingInPanel()) return;
      if (layoutIsMobile()) return; // 휴대폰은 항상 TV 화면
      updateCanvasSeatTimerClasses();
      updateSeatPanelTimers();
      updateWaitingTimersInPanel();
    }, 1000);
  }

  /**
   * 모바일 PWA 가 백그라운드에 오래 머물면 layout_notifications onSnapshot 이 끊긴 채
   * 복귀하는 경우가 있어, 배치 알림 모달이 다시 뜨지 않을 수 있다(layout.html과 동일 원인).
   * 포그라운드 복귀 시 getDoc 으로 한 번 더 직접 확인해 놓친 알림을 잡아준다.
   */
  function recheckGlobalLayoutSeatNotifyOnResume() {
    if (!globalLayoutMobileSeatNotify) return;
    void globalLayoutMobileSeatNotify.showPendingSeatNotificationOnce();
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      if (GL.timerHandle) {
        clearInterval(GL.timerHandle);
        GL.timerHandle = null;
      }
      return;
    }
    if (globalLayoutSessionStarted && !GL.timerHandle) {
      startGlobalLayoutTimer();
    }
    if (globalLayoutSessionStarted) resyncGlobalLayoutOnResume();
    recheckGlobalLayoutSeatNotifyOnResume();
  });
  window.addEventListener("pageshow", () => {
    if (globalLayoutSessionStarted) resyncGlobalLayoutOnResume();
    recheckGlobalLayoutSeatNotifyOnResume();
  });
  window.addEventListener("online", () => {
    if (globalLayoutSessionStarted) resyncGlobalLayoutOnResume();
  });
  window.addEventListener("focus", recheckGlobalLayoutSeatNotifyOnResume);

  window.addEventListener("beforeunload", () => {
    globalLayoutSessionStarted = false;
    disposeGlobalLayoutRealtime();
    void clearMyWaitingPick();
  });

  // 로그인 확인이 오래 안 끝나면 TV 가 빈 채로 멈춰 있지 않게 새로고침 안내 (index 와 같은 방식)
  let glAuthStallBannerShown = false;
  window.setTimeout(() => {
    if (globalLayoutSessionUid || auth.currentUser) return;
    glAuthStallBannerShown = true;
    showFirestoreStallBanner("로그인 확인이 늦어지고 있어요. 연결을 새로고침해 주세요.");
  }, 15_000);

  onAuthStateChanged(auth, async (user) => {
    if (glAuthStallBannerShown) {
      glAuthStallBannerShown = false;
      hideFirestoreStallBanner();
    }
    if (!user) {
      globalLayoutSessionUid = "";
      GL.opsServerVerified = false;
      disposeMyUserProfileRealtime();
      void clearMyWaitingPick();
      leaveForLoginAfterSignedOut();
      return;
    }

    setAuthLaunchHint(user.uid);
    if (isSameAuthSession(globalLayoutSessionUid, user)) {
      GL.currentUser = user;
      void bootstrapAppPush(user.uid);
      if (globalLayoutSessionStarted) refreshGlobalLayoutAdminUi();
      return;
    }

    globalLayoutSessionUid = user.uid;
    GL.opsServerVerified = false;

    try {
      GL.currentUser = user;
      GL.userProfile = readLoginProfileCache(user.uid) || readBootUserProfile(user);
      seedMyUserProfileCache(GL.userProfile);
      markPageBootLoaded(GL.app);

      /* 캐시된 프로필로 권한이 확인되면 대회 메타(서버 왕복)를 기다리지 않고 바로 세션 시작 */
      if (syncGlobalLayoutOpsFromProfile(user)) {
        GL.opsServerVerified = true;
        startGlobalLayoutSession(user);
        void loadGlobalLayoutTournamentMeta().then(() => {
          if (globalLayoutSessionUid !== user.uid) return;
          if (!GL.topicText) {
            GL.topicText = String(GL.currentTournament?.topicText || "");
            GL.topicI18n = GL.currentTournament?.topicI18n || null;
            renderGlobalLayoutTopicBar();
          }
          refreshGlobalLayoutAdminUi();
        });
        void ensureGlobalLayoutOpsChrome(user);
        void refreshGlobalLayoutOpsProfileBackground(user);
        return;
      }

      // 대회 문서 읽기가 느리거나 멈춰도(현장 와이파이·휴대폰 저장소) 좌석·대기 구독은 시작한다 —
      // 예전엔 여기서 끝없이 기다려 근무자 TV 가 아무것도 안 뜬 채 멈춰 있었다. 늦게 오면 그때 반영된다.
      const metaPromise = loadGlobalLayoutTournamentMeta();
      void metaPromise.then(() => {
        if (globalLayoutSessionUid !== user.uid || !globalLayoutSessionStarted) return;
        if (!GL.topicText && GL.currentTournament && "topicText" in GL.currentTournament) {
          GL.topicText = String(GL.currentTournament.topicText || "");
          GL.topicI18n = GL.currentTournament.topicI18n || null;
          renderGlobalLayoutTopicBar();
        }
        refreshGlobalLayoutAdminUi();
      });
      await raceFirestoreTimeout(metaPromise, 3000);

      if (syncGlobalLayoutOpsFromProfile(user)) {
        GL.opsServerVerified = true;
        startGlobalLayoutSession(user);
        void ensureGlobalLayoutOpsChrome(user);
        void refreshGlobalLayoutOpsProfileBackground(user);
        return;
      }

      GL.userProfile = readBootUserProfile(user, GL.userProfile || {});
      seedMyUserProfileCache(GL.userProfile);
      if (syncGlobalLayoutOpsFromProfile(user)) {
        GL.opsServerVerified = true;
        startGlobalLayoutSession(user);
        void ensureGlobalLayoutOpsChrome(user);
        void refreshGlobalLayoutOpsProfileBackground(user);
        return;
      }

      // 운영 권한이 캐시로는 확인되지 않는 사용자 — ensureGlobalLayoutOpsChrome 의
      // 서버 강제 재검증(순차 Firestore 조회 여러 번, 수 초 소요)을 기다리면 좌석·대기열
      // 데이터 로딩까지 그만큼 늦어져 "로딩이 너무 길다"는 문제로 이어진다. 조회 전용
      // 세션을 먼저 시작해 배치도를 즉시 표시하고, ops 권한 재검증은 백그라운드에서 이어서
      // 진행해 실제 운영 권한이 확인되는 즉시 화면을 운영 UI로 승격한다.
      GL.opsServerVerified = false;
      startGlobalLayoutSession(user);
      void ensureGlobalLayoutOpsChrome(user).then((hasOps) => {
        if (hasOps) refreshGlobalLayoutAdminUi();
      });
      void refreshGlobalLayoutOpsProfileBackground(user);
    } catch (err) {
      console.error("global layout init error:", err);
      const detail = String(err?.message || err || "").trim();
      alert(
        detail
          ? `통합 배치도를 불러오지 못했습니다.\n(${detail})`
          : "통합 배치도를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요."
      );
      markPageBootLoaded(GL.app);
    }
  });
}
