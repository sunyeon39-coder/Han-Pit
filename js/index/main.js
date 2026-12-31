import { bindMyDealerCallWatch } from "../shared/dealer-call.js";
import { auth, db } from "../firebase.js";
import { seedIndexTopicBarFromCache } from "./topic-bar.js";
import { previewDealerOpsShell, previewDealerSelfCard } from "./dealer-attendance-render.js";
import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";
import { doc, setDoc } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { resolveStoredUserRole } from "../shared/auth-helpers.js";
import { canShowTournamentOpsUi } from "../shared/tournament-ops-access.js";
import { normalizeAndPersistUserRole } from "../login/user-sync.js";
import { isSameAuthSession } from "../shared/auth-session-guard.js";
import { escapeHtml } from "../shared/dom-utils.js";
import { getTournamentId, resolveRelativePage } from "./core-utils.js";
import { isTournamentActive } from "./time-utils.js";
import { IX, refreshIndexDomRefs } from "./state.js";
import { setAuthLaunchHint, leaveForLoginAfterSignedOut } from "../shared/auth-launch-hint.js";
import { readBootHintUser } from "../shared/boot-hint.js";
import { showFirestoreStallBanner, hideFirestoreStallBanner } from "../shared/firestore-stall-recovery.js";
import {
  loadEvents,
  bindEventsRealtime,
  bindLayoutSeatSummaryRealtime,
  bindIndexGlobalWaitingRealtime,
  render,
  refreshCardStatuses,
  bindMySeatAssignment
} from "./event-cards.js";
import { refreshIndexEventsNow, seedIndexEventsFromSessionCache } from "./event-cards-loaders.js";
import {
  loadDealerAttendanceOnce,
  bindDealerAttendanceRealtime,
  bindDealerSeatRealtime,
  ensureMeRecovered,
  renderDealerOps,
  scheduleRenderDealerOps,
  setupAttendanceLogEvents,
  setupWorkSummaryEvents
} from "./dealer-attendance.js";
import { initTournamentPeriodWatch, blockIfOutOfPeriod, setPeriodBypassCheck } from "./tournament-period.js";
import {
  seedIndexOpsFromSessionCache,
  seedIndexTournamentMetaFromHubCache,
  prefetchIndexOpsFromFirestoreCache,
  bootstrapIndexDealerOps
} from "./index-ops-bootstrap.js";
import {
  syncIndexOpsToolbar,
  previewIndexOpsToolbar,
  resetIndexOpsChromeState,
  getIndexHadOps
} from "./index-ops-chrome.js";
import { setupPayrollPageNav } from "./dealer-payroll-table.js";
import { bootstrapAppPush, ensureForegroundFcmBadgeListener, syncPushOfferButton } from "../shared/fcm-web-push.js";
import { bindAppBadgeClearOnForeground } from "../shared/app-badge-sync.js";
import {
  ensureDocumentShellBackground,
  instantDismissAllBootLoaders,
  markPageBootLoaded
} from "../shared/page-boot-shell.js";
import { bindMyUserProfileRealtime, seedMyUserProfileCache } from "../shared/bind-my-user-profile-realtime.js";
import { disposeIndexRealtimeWatches } from "./index-realtime-dispose.js";
import {
  loadUserProfileForTournamentOps,
  loadUserProfileFresh,
  raceFirestoreTimeout
} from "../shared/load-user-profile.js";
import {
  readBootUserProfile,
  readLoginProfileCache,
  isLoginProfileCacheFresh,
  writeLoginProfileCache
} from "../shared/login-profile-cache.js";
import { indexTournamentMeta } from "./index-page-helpers.js";
import "./dealer-attendance-roster.js";
import "../app_config.js";
import "../shared/app-debug.js";
import { wireIndexPageControls } from "./index-page-controls.js";

const flushAppBadgeIfVisible = bindAppBadgeClearOnForeground(db, auth);
void ensureForegroundFcmBadgeListener();
ensureDocumentShellBackground();
refreshIndexDomRefs();
instantDismissAllBootLoaders();
markPageBootLoaded(IX.root);

function paintIndexFromSessionEarly() {
  const tournamentId = getTournamentId();
  if (!tournamentId) return;
  const cachedName = sessionStorage.getItem(`tournamentName:${tournamentId}`);
  if (cachedName && IX.topbarTournamentName) {
    IX.topbarTournamentName.textContent = cachedName;
  }
  if (seedIndexEventsFromSessionCache()) {
    render();
    refreshCardStatuses();
  }
}
paintIndexFromSessionEarly();

let indexAuthFlowGen = 0;

let indexSessionUid = "";
let indexOpsResyncTimer = 0;

function resolveIndexBootProfile(user) {
  if (!user?.uid) return null;
  const hadCache = !!readLoginProfileCache(user.uid);
  return {
    profile: readBootUserProfile(user),
    fromCache: hadCache,
    stale: hadCache && !isLoginProfileCacheFresh(user.uid)
  };
}

function applyIndexBootProfile(user) {
  if (!user?.uid) return null;
  const loginCached = readLoginProfileCache(user.uid);
  if (loginCached) {
    IX.currentUserProfile = loginCached;
    seedMyUserProfileCache(loginCached);
    applyIndexOpsPermissions(user, { fromCache: true });
    return {
      profile: loginCached,
      fromCache: true,
      stale: !isLoginProfileCacheFresh(user.uid)
    };
  }
  const boot = resolveIndexBootProfile(user);
  if (!boot?.profile) return null;
  IX.currentUserProfile = boot.profile;
  seedMyUserProfileCache(boot.profile);
  applyIndexOpsPermissions(user, { fromCache: boot.fromCache });
  return boot;
}

async function loadIndexUserProfile(user) {
  if (!user?.uid) return null;
  return loadUserProfileForTournamentOps(user.uid, user.email || "", getTournamentId(), {
    preferCacheFirst: true,
    tournamentMeta: indexTournamentMeta()
  });
}

// 대회 기간 밖에도 운영 관리자는 들어올 수 있게
setPeriodBypassCheck(() => indexOpsAccessOk(auth.currentUser));

function indexOpsAccessOk(user = auth.currentUser) {
  const tid = getTournamentId();
  if (!tid || !user) return false;
  return canShowTournamentOpsUi(
    user.email || "",
    IX.currentUserProfile,
    tid,
    indexTournamentMeta(),
    user.uid
  );
}

/** 모바일·PWA — Firestore 지연 시 운영 UI 가 늦게 켜지는 것 재시도 */
async function ensureIndexOpsChrome(user = auth.currentUser) {
  if (!user?.uid) return;
  applyIndexOpsPermissions(user);
  if (indexOpsAccessOk(user)) return;

  const cached = await raceFirestoreTimeout(
    loadUserProfileFresh(user.uid, user.email || "", {
      preferCacheFirst: true,
      skipLoginCache: false
    }),
    5000
  );
  if (cached) {
    IX.currentUserProfile = cached;
    seedMyUserProfileCache(cached);
    writeLoginProfileCache(user.uid, cached);
    applyIndexOpsPermissions(user);
    if (indexOpsAccessOk(user)) return;
  }

  if (isLoginProfileCacheFresh(user.uid) && indexOpsAccessOk(user)) return;

  const profile = await raceFirestoreTimeout(loadIndexUserProfile(user), 8000);
  if (profile) {
    IX.currentUserProfile = profile;
    seedMyUserProfileCache(profile);
    writeLoginProfileCache(user.uid, profile);
  }
  applyIndexOpsPermissions(user);
}

function tryEarlyIndexChromePaint() {
  // 미리 그리기 중 오류가 나도 아래 로그인 처리(onAuthStateChanged 등록)는 막지 않는다 — 예전엔 한 번 던지면
  // 모듈 실행이 멈춰 "내 근무 상태" 칸이 빈 채로 영영 남을 수 있었다
  try {
    paintIndexChromeEarly();
  } catch (err) {
    console.warn("tryEarlyIndexChromePaint:", err);
  }
  ensureDealerOpsMountNotEmpty();
}

/** 근무자 기기에서 "내 근무 상태" 칸이 비어 있으면 "확인 중…" 카드를 넣는다 (서버 확인 뒤 renderDealerOps 가 덮음) */
function ensureDealerOpsMountNotEmpty() {
  try {
    refreshIndexDomRefs();
    if (!IX.dealerOpsMount || IX.dealerOpsMount.childElementCount) return;
    if (document.documentElement.dataset.hanpitOpsHint === "1") return;
    const uid = auth.currentUser?.uid || readBootHintUser()?.uid || "";
    if (uid && getTournamentId()) previewDealerSelfCard(uid);
  } catch (err) {
    console.warn("ensureDealerOpsMountNotEmpty:", err);
  }
}

function paintIndexChromeEarly() {
  const user = auth.currentUser;
  if (!user) {
    // 인증 복원(수백 ms) 전 — 이 기기의 마지막 계정 캐시로 상단·TOPIC·딜러 운영 칸을 미리 그려
    // 로그인 확인 뒤 한꺼번에 튀어나오며 아래 내용이 밀리는 것을 막는다
    refreshIndexDomRefs();
    const tid = getTournamentId();
    if (tid) seedIndexTopicBarFromCache();
    const hint = readBootHintUser();
    const hintUid = hint?.uid || "";
    if (hintUid) syncPushOfferButton(IX.enablePushBtn, hintUid);
    const cached = hint?.profile || null;
    if (cached && tid) {
      seedIndexTournamentMetaFromHubCache();
      if (canShowTournamentOpsUi(cached.email || "", cached, tid, indexTournamentMeta(), hintUid)) {
        previewIndexOpsToolbar();
        previewDealerOpsShell();
        return;
      }
    }
    // 근무자 — 인증 확인(느린 와이파이에서 수십 초)이 끝날 때까지 카드가 비어 있지 않게
    if (hintUid && tid && document.documentElement.dataset.hanpitOpsHint !== "1") previewDealerSelfCard(hintUid);
    return;
  }
  refreshIndexDomRefs();
  if (getTournamentId()) {
    seedIndexTournamentMetaFromHubCache();
    seedIndexTopicBarFromCache();
    seedIndexOpsFromSessionCache();
  }
  applyIndexBootProfile(user);
}

function applyIndexOpsPermissions(user = auth.currentUser, meta = {}) {
  if (!user) return;

  const tid = getTournamentId();
  const email = user.email || "";
  const canOps = canShowTournamentOpsUi(
    email,
    IX.currentUserProfile,
    tid,
    indexTournamentMeta(),
    user.uid
  );

  syncIndexOpsToolbar(canOps);
  // 권한이 그대로면 통째로 다시 그리지 않는다 — 내 사용자 문서는 알림 배지 숫자 등으로 자주 바뀌는데,
  // 그때마다 딜러 운영 칸을 새로 그려 열어 둔 상태 필터(전체/대기/블락…) 목록이 닫혀 몇 번씩 눌러야 했다.
  const opsKey = `${user.uid}:${tid}:${canOps ? 1 : 0}`;
  if (opsKey === lastOpsRenderKey && IX.dealerOpsMount?.childElementCount) {
    scheduleRenderDealerOps();
    return;
  }
  lastOpsRenderKey = opsKey;
  renderDealerOps();
}
let lastOpsRenderKey = "";

async function refreshIndexOpsFromServer(user = auth.currentUser) {
  if (!user?.uid) return;
  try {
    const profile = await loadIndexUserProfile(user);
    if (profile) {
      IX.currentUserProfile = profile;
      seedMyUserProfileCache(profile);
    }
    const hadOps = getIndexHadOps();
    applyIndexOpsPermissions(user);
    if (getTournamentId() && hadOps !== getIndexHadOps()) {
      bindDealerAttendanceRealtime();
      await loadDealerAttendanceOnce({ forceServer: true });
    }
  } catch (err) {
    console.warn("refreshIndexOpsFromServer:", err);
  }
}

async function init() {
  refreshIndexDomRefs();
  markPageBootLoaded(IX.root);

  const bootTournamentId = getTournamentId();
  if (!bootTournamentId) {
    const hubHref = resolveRelativePage("hub.html");
    if (IX.root) {
      IX.root.innerHTML = `
        <section class="index-boot-card" role="status">
          <h2 class="index-boot-title">대회가 선택되지 않았습니다</h2>
          <a class="manage-btn index-boot-btn" href="${escapeHtml(hubHref)}">Han Pit 허브로 이동</a>
        </section>`;
    }
    return;
  }

  sessionStorage.setItem("tournamentId", bootTournamentId);
  seedIndexTopicBarFromCache();

  const paintedFromSession = seedIndexEventsFromSessionCache();
  if (paintedFromSession) {
    render();
  }

  seedIndexTournamentMetaFromHubCache();
  seedIndexOpsFromSessionCache();
  renderDealerOps();

  bindEventsRealtime(bootTournamentId);
  bindLayoutSeatSummaryRealtime(bootTournamentId);
  bindIndexGlobalWaitingRealtime();
  bindDealerAttendanceRealtime();
  bindDealerSeatRealtime();

  void prefetchIndexOpsFromFirestoreCache();

  await loadEvents(bootTournamentId, { forceServer: true });

  void ensureMeRecovered(auth.currentUser)
    .catch((err) => {
      console.error("ensureMeRecovered error:", err);
    })
    .finally(() => {
      scheduleRenderDealerOps();
    });

  render();
  renderDealerOps();
  refreshCardStatuses();

  setupAttendanceLogEvents();
  setupWorkSummaryEvents();
  setupPayrollPageNav();

  applyIndexOpsPermissions(auth.currentUser);
  IX.indexBootComplete = true;
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", wireIndexPageControls, { once: true });
  document.addEventListener("DOMContentLoaded", tryEarlyIndexChromePaint, { once: true });
} else {
  wireIndexPageControls();
  tryEarlyIndexChromePaint();
}

// 로그인 확인이 오래 안 끝나면(휴대폰 저장소가 멈춘 경우 등) 화면이 빈 채로 멈춰 있지 않게 새로고침 안내를 띄운다
const INDEX_AUTH_STALL_MS = 15_000;
window.setTimeout(() => {
  if (indexSessionUid || auth.currentUser) return;
  ensureDealerOpsMountNotEmpty();
  indexAuthStallBannerShown = true;
  showFirestoreStallBanner("로그인 확인이 늦어지고 있어요. 연결을 새로고침해 주세요.");
}, INDEX_AUTH_STALL_MS);
let indexAuthStallBannerShown = false;

onAuthStateChanged(auth, async (user) => {
  if (indexAuthStallBannerShown) {
    indexAuthStallBannerShown = false;
    hideFirestoreStallBanner();
  }
  if (!user) {
    indexSessionUid = "";
    indexAuthFlowGen += 1;
    resetIndexOpsChromeState();
    disposeIndexRealtimeWatches();
    leaveForLoginAfterSignedOut();
    return;
  }
  setAuthLaunchHint(user.uid);

  if (isSameAuthSession(indexSessionUid, user)) {
    void bootstrapAppPush(user.uid);
    return;
  }

  indexSessionUid = user.uid;
  const flow = ++indexAuthFlowGen;
  disposeIndexRealtimeWatches();
  bindMySeatAssignment(user);
  bindMyDealerCallWatch(user);

  try {
    refreshIndexDomRefs();

    const userRef = doc(db, "users", user.uid);
    IX.indexBootComplete = false;

    const boot = applyIndexBootProfile(user);
    // 프로필 캐시가 없으면 위에서 아무것도 안 그린다 — 대회·프로필을 읽는 동안 칸이 비지 않게
    ensureDealerOpsMountNotEmpty();
    if (boot) {
      bindMyUserProfileRealtime(user.uid, {
        email: user.email || "",
        onProfileChange: (profile, meta) => {
          IX.currentUserProfile = profile;
          applyIndexOpsPermissions(user, meta);
        }
      });
      syncPushOfferButton(IX.enablePushBtn, user.uid);
      // 근무자 칸의 「알림 켜기」 안내로 켠 경우에도 상단 버튼 상태를 맞춘다 (js/shared/push-nudge.js)
      if (!window.__hanpitPushChangedBound) {
        window.__hanpitPushChangedBound = true;
        window.addEventListener("hanpit:push-permission-changed", () => {
          const u = auth.currentUser;
          if (u?.uid) syncPushOfferButton(IX.enablePushBtn, u.uid);
        });
      }
      void bootstrapAppPush(user.uid);
      flushAppBadgeIfVisible();
    }

    const profilePromise = (async () => {
      if (flow !== indexAuthFlowGen) return null;
      let profile = await raceFirestoreTimeout(
        loadUserProfileFresh(user.uid, user.email || "", {
          preferCacheFirst: true,
          mergeEmailAllows: true
        }),
        4000
      );
      if (!profile) {
        IX.currentUserProfile = {
          email: user.email || "",
          nickname: user.displayName || "",
          role: resolveStoredUserRole(user.email || "", {}),
          accessCode: ""
        };
        await setDoc(
          userRef,
          {
            email: user.email || "",
            nickname: user.displayName || "",
            role: IX.currentUserProfile.role,
            accessCode: ""
          },
          { merge: true }
        );
        profile = IX.currentUserProfile;
      } else {
        IX.currentUserProfile = profile;
        void normalizeAndPersistUserRole(user.uid, IX.currentUserProfile, user.email || "").then(
          (normalized) => {
            if (normalized) {
              IX.currentUserProfile = normalized;
              applyIndexOpsPermissions(user);
            }
          }
        );
      }
      seedMyUserProfileCache(IX.currentUserProfile);
      writeLoginProfileCache(user.uid, IX.currentUserProfile);
      if (!boot) {
        bindMyUserProfileRealtime(user.uid, {
          email: user.email || "",
          onProfileChange: (p, meta) => {
            IX.currentUserProfile = p;
            applyIndexOpsPermissions(user, meta);
          }
        });
        syncPushOfferButton(IX.enablePushBtn, user.uid);
        void bootstrapAppPush(user.uid);
        flushAppBadgeIfVisible();
      }
      applyIndexOpsPermissions(user);
      return profile;
    })();

    await init();
    if (flow !== indexAuthFlowGen) return;
    await initTournamentPeriodWatch();
    if (flow !== indexAuthFlowGen) return;
    try {
      await raceFirestoreTimeout(profilePromise, 12_000);
    } catch {
      /* 프로필 지연 시에도 bootstrap 은 서버에서 ops 데이터를 읽음 */
    }
    if (flow !== indexAuthFlowGen) return;
    await bootstrapIndexDealerOps({ force: true });
    void refreshIndexOpsFromServer(user);
    void profilePromise
      .then(() => ensureIndexOpsChrome(user))
      .catch(() => null);
  } catch (err) {
    console.error("index auth init error:", err);
    alert("인덱스 데이터를 불러오지 못했습니다.");
  }
});

window.addEventListener("hanpit-index-tournament-ready", () => {
  bindIndexGlobalWaitingRealtime();
  bindDealerAttendanceRealtime();
  applyIndexOpsPermissions(auth.currentUser);
  void bootstrapIndexDealerOps({ force: true });
  void loadDealerAttendanceOnce({ forceServer: true });
  if (IX.events.length) {
    render();
    refreshCardStatuses();
  }
  if (!indexOpsAccessOk(auth.currentUser)) {
    void ensureIndexOpsChrome(auth.currentUser);
  }
});

/* 백그라운드 복귀·재연결 시 이벤트 목록·카드 상태를 즉시 서버 기준으로 맞춤 */
function refreshIndexOnForeground() {
  if (document.visibilityState !== "visible" || !auth.currentUser) return;
  refreshCardStatuses();
  void refreshIndexEventsNow();
}
window.addEventListener("pageshow", refreshIndexOnForeground);
window.addEventListener("online", refreshIndexOnForeground);

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  refreshIndexOnForeground();
  if (indexOpsAccessOk(auth.currentUser)) return;
  window.clearTimeout(indexOpsResyncTimer);
  indexOpsResyncTimer = 0;
  void ensureIndexOpsChrome(auth.currentUser);
});

setInterval(() => {
  if (document.visibilityState === "visible") refreshCardStatuses();
}, 5000);

setInterval(() => {
  if (IX.currentTournament && !isTournamentActive(IX.currentTournament)) {
    void blockIfOutOfPeriod("대회 기간이 종료되어 허브로 이동합니다.");
  }
}, 60000);

window.addEventListener("beforeunload", () => {
  disposeIndexRealtimeWatches();
});
