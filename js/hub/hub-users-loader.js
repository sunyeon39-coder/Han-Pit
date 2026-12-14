/** 허브 사용자 목록 불러오기와 오래된 권한 값 정리 — hub-loaders-realtime.js 에서 분리 */
import { db } from "../firebase.js";
import {
  collection,
  doc,
  getDocs,
  getDocsFromServer,
  updateDoc
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import {
  buildDirectOpsPersistPatch,
  isSystemAdminEmail,
  resolveDirectOpsRole,
  sanitizeAllowedEvents
} from "../shared/auth-helpers.js";
import { getIsAdminUser, normalizeUserDoc, userRecordHasDirectOpsAllow } from "./hub-helpers.js";
import { hubState } from "./hub-state.js";
import { scheduleHubAdminRender } from "./hub-realtime-ui.js";
import { readHubUsersPersistedCache, writeHubUsersSessionCache } from "./hub-users-session-cache.js";
import { isFirestoreQuotaCoolingDown, noteFirestoreQuotaExceeded } from "../shared/firestore-quota-guard.js";
import { shouldSkipEmptyCacheSnapshot } from "./hub-tournaments-loader.js";

/** 직접 허용 유저는 role 이 user 로 깨져도 admin + allowedEvents 를 서버에 유지 */
async function reconcileDirectAllowOpsOnServer(users = []) {
  if (!getIsAdminUser(hubState.currentUser, hubState.currentUserProfile)) return { fixed: 0 };

  const jobs = [];
  for (const u of users || []) {
    if (!u?.uid || isSystemAdminEmail(u.email)) continue;
    if (!userRecordHasDirectOpsAllow(u)) continue;

    const patch = buildDirectOpsPersistPatch(
      {
        role: u._rawRole || u.role,
        allowedEvents: u._rawAllowedEvents ?? u.allowedEvents,
        opsTournamentIds: u._rawOpsTournamentIds,
        email: u.email
      },
      u.email
    );
    if (!patch) continue;

    const rawRole = String(u._rawRole || u.role || "")
      .trim()
      .toLowerCase();
    const rawAllowed = sanitizeAllowedEvents(u._rawAllowedEvents || {});
    const needsRole = rawRole !== "admin";
    const needsEvents =
      Object.keys(rawAllowed).length < Object.keys(patch.allowedEvents || {}).length;

    if (!needsRole && !needsEvents) continue;

    jobs.push({ u, patch });
  }

  // 대상 유저별 문서가 서로 독립적이므로 순차 대기 대신 한 번에 병렬로 반영한다.
  let fixed = 0;
  await Promise.all(
    jobs.map(({ u, patch }) =>
      updateDoc(doc(db, "users", u.uid), patch)
        .then(() => {
          u.role = "admin";
          u._rawRole = "admin";
          u.allowedEvents = patch.allowedEvents;
          u._rawAllowedEvents = { ...patch.allowedEvents };
          u._rawOpsTournamentIds = patch.opsTournamentIds;
          fixed += 1;
        })
        .catch((err) => {
          console.warn("[reconcileDirectAllowOpsOnServer]", u.uid, err?.code || err);
        })
    )
  );
  return { fixed };
}

/** allowedEvents 없는데 opsTournamentIds·role admin 만 남은 문서 정리 */
async function pruneStaleOpsTournamentIdsOnServer(users = []) {
  if (!getIsAdminUser(hubState.currentUser, hubState.currentUserProfile)) {
    return { fixed: 0 };
  }

  const jobs = [];
  for (const u of users || []) {
    if (!u?.uid || isSystemAdminEmail(u.email)) continue;

    const rawAllowed = sanitizeAllowedEvents(u._rawAllowedEvents ?? {});
    const expectedOps = Object.keys(rawAllowed);
    const rawOps = Array.isArray(u._rawOpsTournamentIds)
      ? u._rawOpsTournamentIds.map((id) => String(id || "").trim()).filter(Boolean)
      : [];
    const roleWant = resolveDirectOpsRole(u.email, rawAllowed);
    const rawRole = String(u._rawRole || u.role || "")
      .trim()
      .toLowerCase();

    const opsStale =
      rawOps.length !== expectedOps.length ||
      expectedOps.some((id) => !rawOps.includes(id)) ||
      rawOps.some((id) => !rawAllowed[id]);
    const roleStale = rawRole !== roleWant;

    if (!opsStale && !roleStale) continue;

    jobs.push({ u, rawAllowed, expectedOps, roleWant });
  }

  let fixed = 0;
  await Promise.all(
    jobs.map(({ u, rawAllowed, expectedOps, roleWant }) =>
      updateDoc(doc(db, "users", u.uid), {
        allowedEvents: rawAllowed,
        opsTournamentIds: expectedOps,
        role: roleWant
      })
        .then(() => {
          u.allowedEvents = rawAllowed;
          u._rawAllowedEvents = { ...rawAllowed };
          u._rawOpsTournamentIds = expectedOps;
          u.role = roleWant;
          u._rawRole = roleWant;
          fixed += 1;
        })
        .catch((err) => {
          console.warn("[pruneStaleOpsTournamentIdsOnServer]", u.uid, err?.code || err);
        })
    )
  );
  return { fixed };
}

function healStaleUserRolesFromCache(users = []) {
  for (const u of users) {
    if (!u?.uid) continue;
    if (userRecordHasDirectOpsAllow(u)) continue;

    const raw = String(u._rawRole || "")
      .trim()
      .toLowerCase();
    const resolved = String(u.role || "user")
      .trim()
      .toLowerCase();
    if (!raw || raw === resolved) continue;
    if (raw === "admin" && resolved === "user") continue;
    if (resolved !== "admin") continue;

    void updateDoc(doc(db, "users", u.uid), { role: "admin" }).catch((err) => {
      console.warn("[healStaleUserRole]", u.uid, err?.code || err);
    });
  }
}

/** 시스템 admin 세션 — admin 이메일이 아닌데 role 이 admin 으로 남은 문서만 정리 (직접 허용 allowedEvents 는 유지) */
export async function healNonAdminUsersToBasic(users = [], options = {}) {
  const stripAllowedEvents = options.stripAllowedEvents === true;
  if (!stripAllowedEvents) {
    return { fixed: 0, skipped: true };
  }
  if (!getIsAdminUser(hubState.currentUser, hubState.currentUserProfile)) {
    return { fixed: 0, skipped: true };
  }
  if (hubState.usersRoleHealInFlight) return { fixed: 0, skipped: true };

  // 확인창 문구대로 시스템 admin 외 전원의 role·allowedEvents·opsTournamentIds 를 비운다.
  // (예전엔 직접 허용이 있는 유저를 먼저 걸러내 allowedEvents 가 하나도 지워지지 않았고,
  //  opsTournamentIds 도 남아 rules 의 isAdmin() 이 계속 true 였다)
  const toFix = (users || []).filter((u) => {
    if (!u?.uid) return false;
    if (isSystemAdminEmail(u.email)) return false;
    const rawRole = String(u._rawRole || u.role || "")
      .trim()
      .toLowerCase();
    const rawAllowedKeys = Object.keys(u._rawAllowedEvents || u.allowedEvents || {});
    const rawOps = Array.isArray(u._rawOpsTournamentIds) ? u._rawOpsTournamentIds : [];
    return rawRole === "admin" || rawAllowedKeys.length > 0 || rawOps.length > 0;
  });

  if (!toFix.length) return { fixed: 0 };

  hubState.usersRoleHealInFlight = true;
  let fixed = 0;
  try {
    // 대상 유저 전원을 순차로 하나씩 저장하면 인원이 많을수록 그대로 느려진다.
    // 유저 문서는 서로 독립적이므로 병렬로 보내고, 개별 실패는 나머지를 막지 않게 처리한다.
    await Promise.all(
      toFix.map((u) => {
        const updates = { role: "user", allowedEvents: {}, opsTournamentIds: [] };
        return updateDoc(doc(db, "users", u.uid), updates)
          .then(() => {
            u.role = "user";
            u._rawRole = "user";
            u.allowedEvents = {};
            u._rawAllowedEvents = {};
            u._rawOpsTournamentIds = [];
            fixed += 1;
          })
          .catch((err) => {
            console.error("[healNonAdminUsersToBasic]", u.uid, err);
          });
      })
    );
  } finally {
    hubState.usersRoleHealInFlight = false;
  }

  return { fixed };
}

function healStaleAllowedEventsFromCache(users = []) {
  for (const u of users) {
    if (!u?.uid) continue;
    if (userRecordHasDirectOpsAllow(u)) continue;

    const raw = u._rawAllowedEvents;
    if (!raw || typeof raw !== "object") continue;
    const sanitized = sanitizeAllowedEvents(raw);
    const rawKeys = Object.keys(raw);
    const sanKeys = Object.keys(sanitized);
    if (rawKeys.length > 0 && sanKeys.length === 0) continue;
    const mismatch =
      rawKeys.length !== sanKeys.length ||
      rawKeys.some((k) => raw[k] === true && !sanitized[k]) ||
      rawKeys.some((k) => raw[k] !== true && raw[k] != null);
    if (!mismatch) continue;
    void updateDoc(doc(db, "users", u.uid), { allowedEvents: sanitized }).catch((err) => {
      console.warn("[healStaleAllowedEvents]", u.uid, err?.code || err);
    });
  }
}

let loadAllUsersInflight = null;

/** 서버·캐시 스냅샷이 모두 비었을 때 마지막으로 본 유저 목록으로 복구 */
function restoreUsersFromPersistedCache() {
  if (hubState.usersCache.length) return false;
  const cached = readHubUsersPersistedCache();
  if (!cached?.length) return false;
  hubState.usersCache = cached;
  hubState._hubAdminUsersFp = "";
  return true;
}

/** 허브 부트·관리 모달 직전 — session/localStorage 유저 목록 즉시 반영 */
export function seedHubUsersFromSessionCache() {
  return restoreUsersFromPersistedCache();
}

export function prefetchHubUsersCache() {
  if (hubState.usersCache.length) return Promise.resolve(hubState.usersCache);

  seedHubUsersFromSessionCache();
  if (hubState.usersCache.length) scheduleHubAdminRender();

  return getDocs(collection(db, "users"))
    .then((snap) => {
      if (shouldSkipEmptyCacheSnapshot(snap, hubState.usersCache.length)) {
        return hubState.usersCache;
      }
      if (!snap.empty) {
        applyUsersCacheFromSnap(snap);
        scheduleUsersRoleHealOnServer();
        scheduleHubAdminRender();
        if (snap.metadata?.fromCache && !isFirestoreQuotaCoolingDown()) {
          void refreshUsersFromServer();
        }
        return hubState.usersCache;
      }
      if (!hubState.usersCache.length) restoreUsersFromPersistedCache();
      if (hubState.usersCache.length) scheduleHubAdminRender();
      if (!isFirestoreQuotaCoolingDown()) void refreshUsersFromServer();
      return hubState.usersCache;
    })
    .catch((err) => {
      console.warn("prefetchHubUsersCache:", err?.code || err);
      restoreUsersFromPersistedCache();
      if (hubState.usersCache.length) scheduleHubAdminRender();
      return hubState.usersCache;
    });
}

export function applyUsersCacheFromSnap(snap) {
  if (!snap || snap.empty) {
    if (snap?.metadata?.fromCache && hubState.usersCache.length) return hubState.usersCache;
    if (hubState.usersCache.length) return hubState.usersCache;
    restoreUsersFromPersistedCache();
    return hubState.usersCache;
  }
  hubState.usersCache = snap.docs.map(normalizeUserDoc);
  hubState._hubAdminUsersFp = "";
  if (getIsAdminUser(hubState.currentUser, hubState.currentUserProfile)) {
    healStaleUserRolesFromCache(hubState.usersCache);
    healStaleAllowedEventsFromCache(hubState.usersCache);
  }
  writeHubUsersSessionCache(hubState.usersCache);
  return hubState.usersCache;
}

function scheduleUsersRoleHealOnServer() {
  if (hubState.usersRoleHealDone) return;
  if (!hubState.usersCache.length) return;
  hubState.usersRoleHealDone = true;
  void Promise.all([
    reconcileDirectAllowOpsOnServer(hubState.usersCache),
    pruneStaleOpsTournamentIdsOnServer(hubState.usersCache)
  ])
    .then(([recon, pruned]) => {
      if (recon.fixed > 0) {
        console.info(
          `[reconcileDirectAllowOpsOnServer] 직접 허용 ${recon.fixed}명 role/allowedEvents 복구`
        );
      }
      if (pruned.fixed > 0) {
        console.info(
          `[pruneStaleOpsTournamentIdsOnServer] stale ops/role ${pruned.fixed}명 정리`
        );
        scheduleHubAdminRender();
      }
    })
    .catch((err) => {
      console.error("direct-allow reconcile/prune on loadAllUsers:", err);
    });
}

export async function refreshUsersFromServer() {
  if (isFirestoreQuotaCoolingDown()) return hubState.usersCache;
  try {
    const serverSnap = await getDocsFromServer(collection(db, "users"));
    if (!serverSnap.empty) {
      applyUsersCacheFromSnap(serverSnap);
    }
    scheduleUsersRoleHealOnServer();
    scheduleHubAdminRender();
    return hubState.usersCache;
  } catch (err) {
    noteFirestoreQuotaExceeded(err);
    console.warn("refreshUsersFromServer:", err?.code || err);
    return hubState.usersCache;
  }
}

export async function loadAllUsers(options = {}) {
  const forceServer = options.forceServer === true;
  if (loadAllUsersInflight) {
    if (forceServer) {
      await loadAllUsersInflight;
      return loadAllUsersImpl({ forceServer: true });
    }
    return loadAllUsersInflight;
  }

  loadAllUsersInflight = loadAllUsersImpl(options).finally(() => {
    loadAllUsersInflight = null;
  });
  return loadAllUsersInflight;
}

async function loadAllUsersImpl(options = {}) {
  const forceServer = options.forceServer === true;

  if (!hubState.usersCache.length) {
    seedHubUsersFromSessionCache();
  }

  const showLoading = !hubState.usersCache.length;
  if (showLoading) {
    hubState.usersLoading = true;
    scheduleHubAdminRender();
  }
  try {
    const col = collection(db, "users");

    if (forceServer && !isFirestoreQuotaCoolingDown()) {
      try {
        const serverSnap = await getDocsFromServer(col);
        if (!serverSnap.empty) {
          applyUsersCacheFromSnap(serverSnap);
          scheduleUsersRoleHealOnServer();
          return hubState.usersCache;
        }
      } catch (err) {
        noteFirestoreQuotaExceeded(err);
        console.warn("loadAllUsers forceServer:", err?.code || err);
      }
    }

    const cacheSnap = await getDocs(col);
    if (!cacheSnap.empty) {
      applyUsersCacheFromSnap(cacheSnap);
      scheduleUsersRoleHealOnServer();
      if (cacheSnap.metadata?.fromCache && !isFirestoreQuotaCoolingDown()) {
        void refreshUsersFromServer();
      }
      return hubState.usersCache;
    }

    if (!isFirestoreQuotaCoolingDown()) {
      try {
        const serverSnap = await getDocsFromServer(col);
        applyUsersCacheFromSnap(serverSnap);
        scheduleUsersRoleHealOnServer();
      } catch (err) {
        noteFirestoreQuotaExceeded(err);
        console.warn("loadAllUsers server:", err?.code || err);
        restoreUsersFromPersistedCache();
      }
    } else {
      restoreUsersFromPersistedCache();
    }
    return hubState.usersCache;
  } catch (err) {
    console.error("loadAllUsers error:", err);
    restoreUsersFromPersistedCache();
    return hubState.usersCache;
  } finally {
    hubState.usersLoading = false;
    scheduleHubAdminRender();
  }
}

export async function refreshHubUsersFromServer() {
  return refreshUsersFromServer();
}
