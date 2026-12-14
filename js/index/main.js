import { ensureCardGamesWatch, wireFormGameRowOnce, renderFormGameRow } from "./event-card-games.js";
import { bindMyDealerCallWatch } from "../shared/dealer-call.js";
import { auth, db } from "../firebase.js";

import "./dealer-attendance-roster.js";
import { seedIndexTopicBarFromCache } from "./topic-bar.js";
import { previewDealerOpsShell } from "./dealer-attendance-render.js";
import {
  onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";

import {
  doc,
  setDoc
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";

import "../app_config.js";
import { resolveStoredUserRole } from "../shared/auth-helpers.js";
import { canShowTournamentOpsUi } from "../shared/tournament-ops-access.js";
import { normalizeAndPersistUserRole } from "../login/user-sync.js";

import "../shared/app-debug.js";
import { isSameAuthSession } from "../shared/auth-session-guard.js";
import { openModal, closeModal, escapeHtml } from "../shared/dom-utils.js";
import { openDatetimeScrollPicker } from "../shared/datetime-scroll-picker.js";
import { getTournamentId, resolveRelativePage } from "./core-utils.js";
import { isTournamentActive } from "./time-utils.js";
import { IX, refreshIndexDomRefs } from "./state.js";
import { clearAuthLaunchHint } from "../shared/auth-launch-hint.js";
import { readBootHintUser } from "../shared/boot-hint.js";

import {
  loadEvents,
  bindEventsRealtime,
  bindLayoutSeatSummaryRealtime,
  bindIndexGlobalWaitingRealtime,
  render,
  refreshCardStatuses,
  populateEventSelect,
  renderEventAdminList,
  syncSelectedEventForm,
  resetEventForm,
  makeNextEventDefaults,
  saveEventCard,
  deleteEventCardCurrent,
  bindMySeatAssignment
} from "./event-cards.js";
import { refreshIndexEventsNow, seedIndexEventsFromSessionCache } from "./event-cards-loaders.js";

import {
  loadDealerAttendanceOnce,
  bindDealerAttendanceRealtime,
  bindDealerSeatRealtime,
  ensureMeRecovered,
  renderDealerOps,
  updateDealerAdminList,
  scheduleRenderDealerOps,
  setupAttendanceLogEvents,
  setupWorkSummaryEvents,
  adjustMyCheckedInAt,
  adjustMyCheckedOutAt
} from "./dealer-attendance.js";
import { getDerivedAttendance } from "./dealer-attendance-derived.js";
import { getNowMs } from "./dealer-attendance-format.js";

const ATTENDANCE_LOG_RETENTION_MS = 45 * 24 * 60 * 60 * 1000;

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

import { wireSeatMapListeners } from "./seat-map.js";
import {
  alertFcmRegistrationResult,
  bootstrapAppPush,
  ensureForegroundFcmBadgeListener,
  registerFcmWebPushAndSave,
  syncPushOfferButton
} from "../shared/fcm-web-push.js";
import { bindAppBadgeClearOnForeground } from "../shared/app-badge-sync.js";
import {
  ensureDocumentShellBackground,
  instantDismissAllBootLoaders,
  markPageBootLoaded
} from "../shared/page-boot-shell.js";
import {
  bindMyUserProfileRealtime,
  seedMyUserProfileCache
} from "../shared/bind-my-user-profile-realtime.js";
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
import { bindDealerOpsActionEvents } from "./index-dealer-ops-actions.js";
import { bindIndexGlobalLayoutNav } from "./index-global-layout-nav.js";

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
      }
    }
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
  renderDealerOps();
}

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

function wireIndexPageControls() {
  refreshIndexDomRefs();

  // 모달 닫기/이벤트 바인딩은 boot의 await(loadEvents 등)에 의존하지 않도록
  // 동기 와이어링 시점에 먼저 걸어 둔다. (Firestore 정체로 boot가 멈춰도 닫기 동작 보장)
  setupAttendanceLogEvents();
  setupWorkSummaryEvents();
  setupPayrollPageNav();

  IX.dealerOpsMount?.addEventListener("click", async (e) => {
    const checkInBtn = e.target.closest("[data-edit-check-in]");
    const checkOutBtn = e.target.closest("[data-edit-check-out]");
    if (!checkInBtn && !checkOutBtn) return;

    const user = auth.currentUser;
    if (!user) return;

    const tid = getTournamentId();
    const t = IX.currentTournament;
    const tournamentMeta = t ? { id: t.id, name: t.name, logoText: t.logoText } : null;
    if (
      !canShowTournamentOpsUi(
        user.email,
        IX.currentUserProfile,
        tid,
        tournamentMeta,
        user.uid
      )
    ) {
      return;
    }

    const me = getDerivedAttendance(user);
    const now = getNowMs();
    const isCheckIn = !!checkInBtn;
    const initialMs = isCheckIn ? Number(me?.checkedInAt || 0) : Number(me?.checkedOutAt || 0);
    if (!initialMs) return;

    try {
      const pickedMs = await openDatetimeScrollPicker({
        initialMs: initialMs > 0 ? initialMs : now,
        minMs: now - ATTENDANCE_LOG_RETENTION_MS,
        maxMs: now,
        title: isCheckIn ? "출근 시각" : "퇴근 시각"
      });
      if (pickedMs == null) return;

      const ok = isCheckIn
        ? await adjustMyCheckedInAt(pickedMs)
        : await adjustMyCheckedOutAt(pickedMs);
      if (ok) {
        await loadDealerAttendanceOnce();
        renderDealerOps();
      }
    } catch (err) {
      console.error("adjust attendance time picker error:", err);
    }
  });

  IX.backBtn?.addEventListener("click", () => {
    sessionStorage.removeItem("boxId");
    location.href = resolveRelativePage("hub.html");
  });

  bindIndexGlobalLayoutNav();

  IX.eventAdminBtn?.addEventListener("click", () => {
    wireFormGameRowOnce();
    ensureCardGamesWatch(onCardGamesChangedInAdmin);
    populateEventSelect();
    renderEventAdminList();
    openModal(IX.eventAdminModal);
    void loadEvents().then(() => {
      populateEventSelect();
      renderEventAdminList();
    });
  });

  IX.closeEventAdminBtn?.addEventListener("click", () => {
    closeModal(IX.eventAdminModal);
  });

  IX.eventAdminModal?.addEventListener("click", (e) => {
    if (e.target === IX.eventAdminModal) {
      closeModal(IX.eventAdminModal);
    }
  });

  IX.eventCardSelect?.addEventListener("change", syncSelectedEventForm);

  IX.newEventCardBtn?.addEventListener("click", () => {
    resetEventForm();
    makeNextEventDefaults();
  });

  IX.saveEventCardBtn?.addEventListener("click", saveEventCard);
  IX.deleteEventCardBtn?.addEventListener("click", deleteEventCardCurrent);

  IX.eventCardList?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-pick-id]");
    if (!btn) return;

    IX.eventCardSelect.value = btn.dataset.pickId;
    syncSelectedEventForm();
  });

  IX.dealerOpsMount?.addEventListener("compositionstart", (e) => {
    if (e.target.closest("[data-dealer-search]")) {
      IX.dealerSearchComposing = true;
    }
  });

  IX.dealerOpsMount?.addEventListener("compositionend", (e) => {
    const searchEl = e.target.closest("[data-dealer-search]");
    if (!searchEl) return;

    IX.dealerSearchComposing = false;
    IX.dealerAdminUi.search = String(searchEl.value || "");
    updateDealerAdminList();
  });

  IX.dealerOpsMount?.addEventListener("input", (e) => {
    const searchEl = e.target.closest("[data-dealer-search]");
    if (!searchEl) return;
    if (IX.dealerSearchComposing) return;

    IX.dealerAdminUi.search = String(searchEl.value || "");
    updateDealerAdminList();
  });

  IX.dealerOpsMount?.addEventListener("change", (e) => {
    const filterEl = e.target.closest("[data-dealer-filter]");
    if (filterEl) {
      IX.dealerAdminUi.status = String(filterEl.value || "all");
      updateDealerAdminList();
      return;
    }

    const sortEl = e.target.closest("[data-dealer-sort]");
    if (sortEl) {
      IX.dealerAdminUi.sort = String(sortEl.value || "name");
      updateDealerAdminList();
    }
  });

  bindDealerOpsActionEvents();

  try {
    wireSeatMapListeners();
  } catch (err) {
    console.error("wireSeatMapListeners (index) error:", err);
  }

  bindIndexPushUiOnce();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", wireIndexPageControls, { once: true });
  document.addEventListener("DOMContentLoaded", tryEarlyIndexChromePaint, { once: true });
} else {
  wireIndexPageControls();
  tryEarlyIndexChromePaint();
}

function bindIndexPushUiOnce() {
  const btn = IX.enablePushBtn;
  if (!btn || btn.dataset.indexPushBound === "1") return;
  btn.dataset.indexPushBound = "1";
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
}

onAuthStateChanged(auth, async (user) => {
  if (!user) {
    indexSessionUid = "";
    indexAuthFlowGen += 1;
    resetIndexOpsChromeState();
    disposeIndexRealtimeWatches();
    clearAuthLaunchHint();
    location.replace("./login.html");
    return;
  }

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
    if (boot) {
      bindMyUserProfileRealtime(user.uid, {
        email: user.email || "",
        onProfileChange: (profile, meta) => {
          IX.currentUserProfile = profile;
          applyIndexOpsPermissions(user, meta);
        }
      });
      syncPushOfferButton(IX.enablePushBtn, user.uid);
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

/** 게임 설정이 바뀌면(다른 관리자 · 게임 추가) 카드 관리 폼 · 목록 칩 다시 */
function onCardGamesChangedInAdmin() {
  renderFormGameRow();
  renderEventAdminList();
}
