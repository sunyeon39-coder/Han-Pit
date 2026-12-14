import { auth, db } from "../firebase.js";

import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";

import { normalizeUserProfile } from "../shared/auth-helpers.js";
import { ensureUserDoc, scheduleBackgroundUserProfileSync } from "../login/user-sync.js";
import {
  readLoginProfileCache,
  writeLoginProfileCache
} from "../shared/login-profile-cache.js";
import { getIsAdminUser } from "./hub-helpers.js";
import { isSystemAdminEmail } from "../shared/auth-helpers.js";
import { isAppDebugEnabled } from "../shared/app-debug.js";
import { ensureDocumentShellBackground, instantDismissAllBootLoaders, markPageBootLoaded } from "../shared/page-boot-shell.js";
import { isSameAuthSession } from "../shared/auth-session-guard.js";

import { initHubRefs, hubRefs } from "./hub-dom-refs.js";
import { hubState } from "./hub-state.js";

import { applyHubOpsChrome } from "./hub-ops-chrome.js";
import { renderAdminUserList } from "./hub-admin-ui.js";
import { loadUserProfileFresh, loadUserProfileRevalidated, raceFirestoreTimeout } from "../shared/load-user-profile.js";
import {
  bindHubForegroundAccessResync,
  bindHubPeriodicAccessResync,
  bindMyProfileRealtime,
  bindTournamentsRealtime,
  clearHubProfileCacheResyncDebounce,
  disposeHubForegroundAccessResync,
  disposeHubPeriodicAccessResync,
  loadAllUsers,
  loadTournaments,
  refreshHubTournamentsNow,
  loadUserProfile,
  seedHubTournamentsFromSessionCache,
  seedHubUsersFromSessionCache,
  prefetchHubUsersCache
} from "./hub-loaders-realtime.js";
import { scheduleHubTournamentsRender } from "./hub-realtime-ui.js";
import { wireHanSupportHub } from "./hub-han-support.js";
import {
  alertFcmRegistrationResult,
  bootstrapAppPush,
  ensureForegroundFcmBadgeListener,
  registerFcmWebPushAndSave,
  syncPushOfferButton
} from "../shared/fcm-web-push.js";
import {
  bindGlobalSeatNotificationWatch,
  disposeGlobalSeatNotificationWatch,
  wireGlobalSeatNotificationVisibilityResync
} from "../shared/global-seat-notification-watch.js";
import { bindAppBadgeClearOnForeground } from "../shared/app-badge-sync.js";
import { setAuthLaunchHint, clearAuthLaunchHint } from "../shared/auth-launch-hint.js";
import { readBootHintUser } from "../shared/boot-hint.js";
import { wireHubAdminControls } from "./hub-admin-controls.js";

initHubRefs();
ensureDocumentShellBackground();
instantDismissAllBootLoaders();
markPageBootLoaded(hubRefs.eventListEl);

// 인증 복원 전 — 이 기기의 마지막 계정 프로필로 첫 목록을 그려, 대회 카드가 잠김으로 보였다가
// 풀리는 깜빡임을 막는다 (실제 계정이 다르면 onAuthStateChanged 가 다시 그리고, 로그아웃이면 login 으로)
let hubBootProfileUid = "";
{
  const hint = readBootHintUser();
  const hintUid = hint?.uid || "";
  // 알림 버튼도 로그인 확인 뒤 늦게 나타나 상단 버튼이 옆으로 밀렸다 — uid 만 있으면 바로 표시
  if (hintUid) syncPushOfferButton(hubRefs.hubEnablePushBtn, hintUid);
  const bootProfile = hint?.profile || null;
  if (bootProfile && !hubState.currentUserProfile) {
    hubState.currentUserProfile = bootProfile;
    hubBootProfileUid = hintUid;
  }
}
const hubSeededFromSession = seedHubTournamentsFromSessionCache({ todayOnly: true });
seedHubUsersFromSessionCache();
hubState.tournamentsListReady = hubSeededFromSession;
hubState.tournamentsBootstrapping = !hubSeededFromSession;
if (hubSeededFromSession) scheduleHubTournamentsRender();

let hubSessionUid = "";
let disposeGlobalSeatNotifyVisibility = null;

const flushAppBadgeIfVisible = bindAppBadgeClearOnForeground(db, auth);
void ensureForegroundFcmBadgeListener();

const disposeHanSupportHub = wireHanSupportHub({ hubRefs, hubState });

function bindHubPushUiOnce() {
  const btn = hubRefs.hubEnablePushBtn;
  if (!btn || btn.dataset.hubPushBound === "1") return;
  btn.dataset.hubPushBound = "1";
  btn.addEventListener("click", async () => {
    const u = hubState.currentUser ?? auth.currentUser;
    if (!u?.uid) {
      alert("로그인을 확인하는 중입니다. 잠시 후 다시 눌러 주세요.");
      return;
    }
    const r = await registerFcmWebPushAndSave(u.uid);
    alertFcmRegistrationResult(r);
    syncPushOfferButton(btn, u.uid);
  });
}

bindHubPushUiOnce();

wireHubAdminControls();

function ensureHubSessionContinuity(user) {
  applyHubOpsChrome(user);
  paintHubTournamentList();

  if (!hubState.currentUserProfile) {
    const cached = readLoginProfileCache(user.uid);
    if (cached) {
      hubState.currentUserProfile = cached;
      applyHubOpsChrome(user);
      paintHubTournamentList();
    }
    void loadUserProfileFresh(user.uid, user.email || "", { preferCacheFirst: true })
      .then((fresh) => {
        if (!fresh || hubState.currentUser?.uid !== user.uid) return;
        hubState.currentUserProfile = fresh;
        writeLoginProfileCache(user.uid, fresh);
        applyHubOpsChrome(user);
        paintHubTournamentList();
      })
      .catch((err) => console.warn("hub session profile refresh:", err));
  }

  if (!hubState.tournamentsListReady || !hubState.tournamentsCache.length) {
    void loadTournaments()
      .then(() => {
        if (hubState.currentUser?.uid !== user.uid) return;
        hubState.tournamentsListReady = true;
        hubState.tournamentsBootstrapping = false;
        paintHubTournamentList();
      })
      .catch((err) => console.warn("hub session tournaments refresh:", err));
  }

  if (hubRefs.adminModal?.classList.contains("show") && !hubState.usersCache.length) {
    void loadAllUsers({ forceServer: false }).then(() => renderAdminUserList());
  }
}

function paintHubTournamentList() {
  scheduleHubTournamentsRender();
}

/** Access Manage는 시스템 admin 이메일만 필요 — Firestore 프로필·대회 로드 전에 표시 */
function applyHubAccessChromeEarly(user) {
  if (!user) return;
  applyHubOpsChrome(user);
  if (!isSystemAdminEmail(user.email || "")) return;
  seedHubUsersFromSessionCache();
  void prefetchHubUsersCache()
    .then(() => {
      if (hubState.currentUser?.uid !== user.uid) return;
      if (hubRefs.adminModal?.classList.contains("show")) renderAdminUserList();
    })
    .catch((err) => {
      console.warn("prefetchHubUsersCache:", err);
    });
  void loadAllUsers()
    .then(() => {
      if (hubState.currentUser?.uid !== user.uid) return;
      if (hubRefs.adminModal?.classList.contains("show")) renderAdminUserList();
    })
    .catch((err) => {
      console.warn("preload loadAllUsers:", err);
    });
}

function disposeHubSessionWatches() {
  hubState.hubProfileWatchUid = null;
  clearHubProfileCacheResyncDebounce();
  disposeHubPeriodicAccessResync();
  if (hubState.stopMyProfileWatch) {
    hubState.stopMyProfileWatch();
    hubState.stopMyProfileWatch = null;
  }
  if (hubState.stopTournamentsWatch) {
    hubState.stopTournamentsWatch();
    hubState.stopTournamentsWatch = null;
  }
  if (hubState.stopUsersWatch) {
    hubState.stopUsersWatch();
    hubState.stopUsersWatch = null;
  }
  disposeHubForegroundAccessResync();
}

async function bootstrapHubSession(user) {
  const flow = ++hubState.hubAuthFlowGen;
  // 미리 그린 프로필이 다른 계정 것이면 버린다
  if (hubBootProfileUid && hubBootProfileUid !== user.uid) hubState.currentUserProfile = null;
  hubBootProfileUid = "";
  let bootTimeoutId = 0;
  if (!hubState.tournamentsCache.length) {
    hubState.tournamentsBootstrapping = true;
  }

  const cachedProfile = readLoginProfileCache(user.uid);
  if (cachedProfile) {
    hubState.currentUserProfile = cachedProfile;
    writeLoginProfileCache(user.uid, hubState.currentUserProfile);
    if (hubState.tournamentsCache.length > 0) {
      paintHubTournamentList();
    }
  }

  applyHubAccessChromeEarly(user);

  /* 프로필 로드를 기다리지 않고 대회 목록 서버 확인·실시간 구독을 바로 시작 */
  bindTournamentsRealtime();
  void refreshHubTournamentsNow();

  try {
  bootTimeoutId = window.setTimeout(() => {
    if (flow !== hubState.hubAuthFlowGen) return;
    if (!hubRefs.eventListEl?.classList.contains("event-list--loading")) return;
    if (!hubState.tournamentsCache.length) {
      seedHubTournamentsFromSessionCache();
    }
    hubState.tournamentsListReady = true;
    hubState.tournamentsBootstrapping = false;
    paintHubTournamentList();
  }, 2500);

  let [profile] = await Promise.all([
    raceFirestoreTimeout(
      loadUserProfileFresh(user.uid, user.email || "", { preferCacheFirst: true }),
      4000
    ).catch(() => hubState.currentUserProfile || null),
    raceFirestoreTimeout(loadTournaments(), 8000)
      .catch(() => hubState.tournamentsCache)
      .finally(() => {
        if (flow !== hubState.hubAuthFlowGen) return;
        hubState.tournamentsListReady = true;
        hubState.tournamentsBootstrapping = false;
      })
  ]);

  void loadUserProfileRevalidated(user.uid, user.email || "")
    .then((fresh) => {
      if (flow !== hubState.hubAuthFlowGen || hubState.currentUser?.uid !== user.uid) return;
      if (!fresh) return;
      hubState.currentUserProfile = fresh;
      writeLoginProfileCache(user.uid, fresh);
      applyHubOpsChrome(user);
      paintHubTournamentList();
    })
    .catch((err) => console.warn("hub profile revalidate:", err));
  if (flow !== hubState.hubAuthFlowGen || hubState.currentUser?.uid !== user.uid) return;

  if (!profile) {
    const ensured = await ensureUserDoc(user);
    if (ensured?.profile) {
      profile = normalizeUserProfile(ensured.profile, user.email || "");
    } else {
      profile = await loadUserProfile(user.uid, user.email || "");
    }
  }

  if (!profile) {
    profile = normalizeUserProfile(
      {
        email: user.email || "",
        nickname: user.displayName || "",
        accessCode: "",
        allowedEvents: {}
      },
      user.email || ""
    );
    void ensureUserDoc(user).catch((err) => {
      console.warn("ensureUserDoc (background):", err);
    });
  }

  hubState.currentUserProfile = profile;
  writeLoginProfileCache(user.uid, profile);
  applyHubOpsChrome(user);
  paintHubTournamentList();
  if (flow !== hubState.hubAuthFlowGen || hubState.currentUser?.uid !== user.uid) return;

  scheduleBackgroundUserProfileSync(user);

  bindMyProfileRealtime(user.uid);

  if (isAppDebugEnabled()) {
    console.debug("[HUB AUTH]", {
      uid: user.uid,
      email: user.email || "",
      profile: hubState.currentUserProfile,
      isAdmin: hubState.currentUserProfile?.role === "admin"
    });
  }

  applyHubAccessChromeEarly(user);

  syncPushOfferButton(hubRefs.hubEnablePushBtn, user.uid);
  void bootstrapAppPush(user.uid);
  bindGlobalSeatNotificationWatch(user);
  if (disposeGlobalSeatNotifyVisibility) disposeGlobalSeatNotifyVisibility();
  disposeGlobalSeatNotifyVisibility = wireGlobalSeatNotificationVisibilityResync(user);
  flushAppBadgeIfVisible();

  if (flow !== hubState.hubAuthFlowGen || hubState.currentUser?.uid !== user.uid) return;
  bindHubForegroundAccessResync(user.uid);

  const isAdmin = getIsAdminUser(user, hubState.currentUserProfile);
  if (!isAdmin) {
    bindHubPeriodicAccessResync(user.uid);
  } else {
    disposeHubPeriodicAccessResync();
  }
  } finally {
    if (bootTimeoutId) clearTimeout(bootTimeoutId);
    hubState.tournamentsBootstrapping = false;
    if (!hubState.tournamentsListReady) hubState.tournamentsListReady = true;
    if (flow === hubState.hubAuthFlowGen && hubState.currentUser?.uid === user.uid) {
      paintHubTournamentList();
    }
  }
}

onAuthStateChanged(auth, (user) => {
  if (!user) {
    hubSessionUid = "";
    hubState.hubAuthFlowGen = 0;
    hubState.currentUser = null;
    hubState.currentUserProfile = null;
    disposeGlobalSeatNotificationWatch();
    if (disposeGlobalSeatNotifyVisibility) {
      disposeGlobalSeatNotifyVisibility();
      disposeGlobalSeatNotifyVisibility = null;
    }
    disposeHubSessionWatches();
    clearAuthLaunchHint();
    location.replace("./login.html");
    return;
  }

  setAuthLaunchHint(user.uid);

  if (isSameAuthSession(hubSessionUid, user)) {
    hubState.currentUser = user;
    applyHubAccessChromeEarly(user);
    if (!hubState.currentUserProfile || !hubState.tournamentsListReady) {
      void bootstrapHubSession(user);
    } else {
      ensureHubSessionContinuity(user);
    }
    void bootstrapAppPush(user.uid);
    bindGlobalSeatNotificationWatch(user);
    return;
  }

  hubSessionUid = user.uid;
  hubState.currentUser = user;
  applyHubAccessChromeEarly(user);
  disposeHubSessionWatches();

  const run = bootstrapHubSession(user)
    .catch((err) => {
      console.error("hub auth init error:", err);
      hubState.tournamentsBootstrapping = false;
      hubState.tournamentsListReady = true;
      if (!hubState.tournamentsCache.length) {
        seedHubTournamentsFromSessionCache();
      }
      paintHubTournamentList();
      alert("허브 데이터를 불러오지 못했습니다.");
    })
    .finally(() => {
      hubState.tournamentsBootstrapping = false;
      if (!hubState.tournamentsListReady) hubState.tournamentsListReady = true;
      if (hubState.currentUser?.uid === user.uid) {
        paintHubTournamentList();
      }
    });

  void run;
});

window.addEventListener("beforeunload", () => {
  if (hubState.stopTournamentsWatch) hubState.stopTournamentsWatch();
  if (hubState.stopUsersWatch) hubState.stopUsersWatch();
  if (hubState.stopMyProfileWatch) hubState.stopMyProfileWatch();
  hubState.hubProfileWatchUid = null;
  clearHubProfileCacheResyncDebounce();
  disposeHubPeriodicAccessResync();
  disposeHubForegroundAccessResync();
  disposeHanSupportHub();
});

