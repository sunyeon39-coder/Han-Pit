import { db } from "../firebase.js";
import { collection, doc, onSnapshot } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { mergeOpsProfile, normalizeUserProfile } from "../shared/auth-helpers.js";
import {
  enrichProfileWithEmailAllows,
  loadUserProfileFresh,
  loadUserProfileRevalidated
} from "../shared/load-user-profile.js";
import { writeLoginProfileCache } from "../shared/login-profile-cache.js";
import { syncLoginCacheForOpsProfile } from "../shared/tournament-ops-access.js";
import { normalizeTournamentDoc, sortTournaments, getIsAdminUser } from "./hub-helpers.js";
import { applyHubOpsChrome } from "./hub-ops-chrome.js";
import { hubState } from "./hub-state.js";
import { hubRefs } from "./hub-dom-refs.js";
import { scheduleHubTournamentsRender, scheduleHubAdminRender } from "./hub-realtime-ui.js";
import { populateTournamentSelect } from "./hub-admin-ui.js";
import { writeHubTournamentsSessionCache } from "./hub-tournaments-session-cache.js";
import {
  isFirestoreQuotaCoolingDown,
  noteFirestoreQuotaExceeded
} from "../shared/firestore-quota-guard.js";
import { refreshHubTournamentsNow, restoreTournamentsFromPersistedCache, shouldSkipEmptyCacheSnapshot } from "./hub-tournaments-loader.js";
import { applyUsersCacheFromSnap, loadAllUsers, refreshUsersFromServer } from "./hub-users-loader.js";
export {
  healNonAdminUsersToBasic,
  loadAllUsers,
  prefetchHubUsersCache,
  refreshHubUsersFromServer,
  seedHubUsersFromSessionCache
} from "./hub-users-loader.js";
export {
  loadTournaments,
  prefetchHubTournamentsCache,
  refreshHubTournamentsNow,
  removeHubTournamentFromCache,
  seedHubTournamentsFromSessionCache,
  upsertHubTournamentInCache
} from "./hub-tournaments-loader.js";

export async function loadUserProfile(uid, email = "") {
  try {
    return await loadUserProfileRevalidated(uid, email);
  } catch (err) {
    console.error("loadUserProfile error:", err);
    return hubState.currentUserProfile || null;
  }
}

export function bindTournamentsRealtime() {
  if (hubState.stopTournamentsWatch) {
    hubState.stopTournamentsWatch();
    hubState.stopTournamentsWatch = null;
  }

  hubState.stopTournamentsWatch = onSnapshot(
    collection(db, "tournaments"),
    (snap) => {
      if (shouldSkipEmptyCacheSnapshot(snap, hubState.tournamentsCache.length)) return;

      /* 영구 캐시(IndexedDB) 첫 스냅샷은 전날 목록일 수 있음 — 이미 보이는 목록이 있으면 덮지 말고 서버 값을 바로 받음 */
      if (snap.metadata?.fromCache) {
        void refreshHubTournamentsNow();
        if (hubState.tournamentsCache.length) return;
      }

      if (snap.empty) {
        void refreshHubTournamentsNow();
        return;
      } else {
        hubState.tournamentsCache = sortTournaments(snap.docs.map(normalizeTournamentDoc));
        hubState.tournamentsListReady = true;
        writeHubTournamentsSessionCache(hubState.tournamentsCache);
      }

      scheduleHubTournamentsRender();

      if (
        getIsAdminUser(hubState.currentUser, hubState.currentUserProfile) &&
        hubRefs.adminModal?.classList.contains("show")
      ) {
        populateTournamentSelect();
        scheduleHubAdminRender();
      }
    },
    (err) => {
      console.error("bindTournamentsRealtime error:", err);
      if (!hubState.tournamentsCache.length) restoreTournamentsFromPersistedCache();
      hubState.tournamentsListReady = true;
      hubState.tournamentsBootstrapping = false;
      scheduleHubTournamentsRender();
    }
  );
}

export function disposeUsersRealtime() {
  if (hubState.stopUsersWatch) {
    hubState.stopUsersWatch();
    hubState.stopUsersWatch = null;
  }
}

export function bindUsersRealtime() {
  if (hubState.stopUsersWatch) {
    hubState.stopUsersWatch();
    hubState.stopUsersWatch = null;
  }

  hubState.stopUsersWatch = onSnapshot(
    collection(db, "users"),
    (snap) => {
      if (shouldSkipEmptyCacheSnapshot(snap, hubState.usersCache.length)) return;

      if (snap.empty) {
        void loadAllUsers({ forceServer: true }).then(() => scheduleHubAdminRender());
        return;
      }

      applyUsersCacheFromSnap(snap);
      scheduleHubAdminRender();

      if (snap.metadata?.fromCache) {
        void refreshUsersFromServer();
      }
    },
    (err) => {
      console.error("bindUsersRealtime error:", err);
      if (!hubState.usersCache.length) {
        void loadAllUsers().then(() => scheduleHubAdminRender());
      }
    }
  );
}

let hubProfileCacheResyncTimer = null;

export function clearHubProfileCacheResyncDebounce() {
  if (hubProfileCacheResyncTimer) {
    clearTimeout(hubProfileCacheResyncTimer);
    hubProfileCacheResyncTimer = null;
  }
}

let hubPeriodicAccessTimer = null;

export function disposeHubPeriodicAccessResync() {
  if (hubPeriodicAccessTimer) {
    clearInterval(hubPeriodicAccessTimer);
    hubPeriodicAccessTimer = null;
  }
}

/** PWA 등에서 리스너가 멈춰도 주기적으로 서버와 맞춤 — quota 절약을 위해 간격을 길게 */
export function bindHubPeriodicAccessResync(uid) {
  disposeHubPeriodicAccessResync();
  if (!uid) return;

  hubPeriodicAccessTimer = window.setInterval(() => {
    if (document.visibilityState !== "visible") return;
    if (hubState.currentUser?.uid !== uid) return;
    void resyncHubAccessFromServer(uid);
  }, 5 * 60_000);
}

/** 운영진이 코드·직접 허용을 바꿀 때 허브 카드(접근 제한)가 새로고침 없이 갱신되도록 */
export function bindMyProfileRealtime(uid) {
  if (!uid) return;

  clearHubProfileCacheResyncDebounce();

  if (hubState.stopMyProfileWatch) {
    hubState.stopMyProfileWatch();
    hubState.stopMyProfileWatch = null;
  }
  hubState.hubProfileWatchUid = null;

  hubState.stopMyProfileWatch = onSnapshot(
    doc(db, "users", uid),
    (snap) => {
      if (!snap.exists()) {
        if (snap.metadata?.fromCache && hubState.currentUserProfile) return;
        scheduleHubTournamentsRender();
        return;
      }

      const email =
        hubState.currentUser?.email || hubState.currentUserProfile?.email || "";
      const rawData = snap.data() || {};
      const merged = mergeOpsProfile(
        hubState.currentUserProfile,
        normalizeUserProfile(rawData, email),
        snap.metadata || {},
        rawData
      );
      const fromCache = snap.metadata?.fromCache === true;
      void enrichProfileWithEmailAllows(uid, email, merged, { preferCacheFirst: fromCache }).then(
        (profile) => {
          hubState.currentUserProfile = { ...(hubState.currentUserProfile || {}), ...profile };
          syncLoginCacheForOpsProfile(uid, hubState.currentUserProfile);
          applyHubOpsChrome(hubState.currentUser);
          scheduleHubTournamentsRender();

          const isAdmin = getIsAdminUser(hubState.currentUser, hubState.currentUserProfile);
          if (isAdmin && hubRefs.adminModal?.classList.contains("show")) {
            populateTournamentSelect();
            scheduleHubAdminRender();
          }
        }
      ).catch((err) => console.warn("bindMyProfileRealtime enrich:", err?.code || err));

      if (snap.metadata.fromCache) {
        /* onSnapshot + resyncHubAccessFromServer(90s) 로 충분 — 캐시마다 forceServer resync 제거 */
      }
    },
    (err) => {
      console.error("bindMyProfileRealtime error:", err);
    }
  );

  hubState.hubProfileWatchUid = uid;
}

/**
 * 홈 화면(PWA)·사파리 standalone 등에서 백그라운드 후 캐시/리스너가 늦을 때
 * 서버 기준으로 프로필·대회 목록을 다시 읽어 접근 카드를 맞춥니다.
 */
export async function resyncHubAccessFromServer(uid, options = {}) {
  const user = hubState.currentUser;
  if (!uid || !user?.uid || uid !== user.uid) return;
  if (isFirestoreQuotaCoolingDown()) return;

  const force = options.force === true;
  const now = Date.now();
  if (!force && now - lastHubAccessResyncAt < HUB_ACCESS_RESYNC_MIN_MS) return;
  lastHubAccessResyncAt = now;

  try {
    const profile = await loadUserProfileFresh(uid, user.email || "", {
      preferCacheFirst: true,
      skipLoginCache: false
    });
    if (profile) {
      hubState.currentUserProfile = profile;
      writeLoginProfileCache(uid, profile);
      applyHubOpsChrome(user);
    }

    await refreshHubTournamentsNow();

    const isAdmin = getIsAdminUser(hubState.currentUser, hubState.currentUserProfile);
    if (isAdmin) {
      await loadAllUsers({ forceServer: true });
      if (hubRefs.adminModal?.classList.contains("show")) {
        populateTournamentSelect();
      }
      scheduleHubAdminRender();
    }
  } catch (err) {
    noteFirestoreQuotaExceeded(err);
    console.warn("resyncHubAccessFromServer:", err?.code || err);
  }
}

let hubForegroundResyncDispose = null;
let lastHubAccessResyncAt = 0;
const HUB_ACCESS_RESYNC_MIN_MS = 90_000;

export function disposeHubForegroundAccessResync() {
  if (typeof hubForegroundResyncDispose === "function") {
    hubForegroundResyncDispose();
    hubForegroundResyncDispose = null;
  }
}

/** 앱이 다시 보이거나 네트워크가 돌아올 때 서버와 한 번 맞춤 (새로고침 없는 PWA 대응) */
export function bindHubForegroundAccessResync(uid) {
  disposeHubForegroundAccessResync();
  if (!uid) return;

  const boundAt = Date.now();
  let timer = null;

  const schedule = (immediate) => {
    if (!hubState.currentUser || hubState.currentUser.uid !== uid) return;
    if (document.visibilityState !== "visible") return;

    const elapsed = Date.now() - boundAt;
    if (!immediate && elapsed < 4000) return;

    clearTimeout(timer);
    const delay = immediate ? 0 : 300;
    timer = setTimeout(() => {
      timer = null;
      void resyncHubAccessFromServer(uid);
    }, delay);
  };

  /* 대회 목록은 스로틀 없이 즉시 서버 확인 — 복귀 시 전날 대회가 남아 보이지 않게 */
  const refreshTournamentsIfVisible = () => {
    if (!hubState.currentUser || hubState.currentUser.uid !== uid) return;
    if (document.visibilityState !== "visible") return;
    void refreshHubTournamentsNow();
  };

  const onVisibility = () => {
    if (document.visibilityState === "visible") {
      refreshTournamentsIfVisible();
      schedule(false);
    }
  };

  const onPageShow = (ev) => {
    refreshTournamentsIfVisible();
    if (ev.persisted) schedule(true);
    else if (document.visibilityState === "visible") schedule(false);
  };

  const onOnline = () => {
    refreshTournamentsIfVisible();
    schedule(true);
  };

  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pageshow", onPageShow);
  window.addEventListener("online", onOnline);

  hubForegroundResyncDispose = () => {
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pageshow", onPageShow);
    window.removeEventListener("online", onOnline);
    clearTimeout(timer);
  };
}
