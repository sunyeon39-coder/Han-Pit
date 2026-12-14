/** 허브 대회 목록 불러오기 — 기기 저장값으로 먼저 그리고 서버값으로 맞춤 — hub-loaders-realtime.js 에서 분리 */
import { db } from "../firebase.js";
import { collection, getDocs, getDocsFromServer } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { normalizeTournamentDoc, sortTournaments } from "./hub-helpers.js";
import { hubState } from "./hub-state.js";
import { scheduleHubTournamentsRender } from "./hub-realtime-ui.js";
import {
  readHubTournamentsLegacyCache,
  readHubTournamentsPersistedCache,
  readHubTournamentsTodayCache,
  writeHubTournamentsSessionCache
} from "./hub-tournaments-session-cache.js";
import { isFirestoreQuotaCoolingDown, noteFirestoreQuotaExceeded } from "../shared/firestore-quota-guard.js";

/** 오프라인·PWA에서 빈 캐시 스냅샷이 서버로 읽은 목록을 지우는 것을 막음 */
export function shouldSkipEmptyCacheSnapshot(snap, cachedCount = 0) {
  return Boolean(snap?.empty && snap.metadata?.fromCache && cachedCount > 0);
}

let tournamentsServerFetch = null;

/**
 * 서버에서 대회 목록을 바로 다시 읽어 카드 갱신 — 실시간 구독 유무와 무관.
 * 영구 캐시/백그라운드 복귀 직후 전날 대회가 남아 보이는 지연을 없앱니다.
 */
export function refreshHubTournamentsNow() {
  if (isFirestoreQuotaCoolingDown()) return Promise.resolve(hubState.tournamentsCache);
  if (tournamentsServerFetch) return tournamentsServerFetch;
  tournamentsServerFetch = getDocsFromServer(collection(db, "tournaments"))
    .then((serverSnap) => {
      applyTournamentsSnap(serverSnap);
      hubState.tournamentsListReady = true;
      hubState.tournamentsBootstrapping = false;
      scheduleHubTournamentsRender();
      return hubState.tournamentsCache;
    })
    .catch((err) => {
      noteFirestoreQuotaExceeded(err);
      console.warn("refreshHubTournamentsNow:", err?.code || err);
      return hubState.tournamentsCache;
    })
    .finally(() => {
      tournamentsServerFetch = null;
    });
  return tournamentsServerFetch;
}

async function refreshTournamentsFromServer() {
  if (hubState.stopTournamentsWatch || isFirestoreQuotaCoolingDown()) return;
  try {
    const serverSnap = await getDocsFromServer(collection(db, "tournaments"));
    applyTournamentsSnap(serverSnap);
    hubState.tournamentsListReady = true;
    scheduleHubTournamentsRender();
  } catch (err) {
    noteFirestoreQuotaExceeded(err);
    console.warn("refreshTournamentsFromServer:", err?.code || err);
    if (!hubState.tournamentsCache.length) restoreTournamentsFromPersistedCache();
  }
}

export function restoreTournamentsFromPersistedCache() {
  const cached = readHubTournamentsPersistedCache() || readHubTournamentsLegacyCache();
  if (!cached?.length) return false;
  hubState.tournamentsCache = sortTournaments(cached);
  return true;
}

/** 대회 저장 직후 로컬·persisted 캐시 즉시 반영 */
export function upsertHubTournamentInCache(entry = {}) {
  const id = String(entry.id || "").trim();
  if (!id) return;
  const row = {
    id,
    name: String(entry.name || id).trim(),
    startDate: String(entry.startDate || "").trim(),
    endDate: String(entry.endDate || "").trim(),
    logoText: String(entry.logoText || "HAN").trim(),
    requiredCode: String(entry.requiredCode || "").trim()
  };
  const next = hubState.tournamentsCache.filter((t) => t.id !== id);
  next.push(row);
  hubState.tournamentsCache = sortTournaments(next);
  writeHubTournamentsSessionCache(hubState.tournamentsCache);
  hubState.tournamentsListReady = true;
  scheduleHubTournamentsRender();
}

export function removeHubTournamentFromCache(tournamentId = "") {
  const id = String(tournamentId || "").trim();
  if (!id) return;
  hubState.tournamentsCache = hubState.tournamentsCache.filter((t) => t.id !== id);
  writeHubTournamentsSessionCache(hubState.tournamentsCache);
  scheduleHubTournamentsRender();
}

/** 빈 Firestore 스냅샷으로 목록을 지우지 않음 — 데이터가 있을 때만 갱신 */
function applyTournamentsSnap(snap) {
  // 서버가 확인한 빈 목록(모든 대회 삭제)은 그대로 반영 — 예전엔 이전 목록을 유지·복구해 삭제한 대회가 계속 보였다
  if (snap?.empty && snap.metadata?.fromCache === false) {
    hubState.tournamentsCache = [];
    writeHubTournamentsSessionCache([]);
    return hubState.tournamentsCache;
  }
  if (!snap || snap.empty) {
    if (snap?.metadata?.fromCache) return hubState.tournamentsCache;
    if (hubState.tournamentsCache.length > 0) return hubState.tournamentsCache;
    restoreTournamentsFromPersistedCache();
    return hubState.tournamentsCache;
  }
  hubState.tournamentsCache = sortTournaments(snap.docs.map(normalizeTournamentDoc));
  writeHubTournamentsSessionCache(hubState.tournamentsCache);
  return hubState.tournamentsCache;
}

/** 허브 부트 직후 캐시만으로 목록을 먼저 그립니다. */
export function prefetchHubTournamentsCache() {
  return getDocs(collection(db, "tournaments"))
    .then((snap) => {
      if (shouldSkipEmptyCacheSnapshot(snap, hubState.tournamentsCache.length)) return;
      if (!snap.empty) {
        applyTournamentsSnap(snap);
        hubState.tournamentsListReady = true;
        scheduleHubTournamentsRender();
        if (snap.metadata?.fromCache) void refreshTournamentsFromServer();
      } else if (!hubState.tournamentsCache.length) {
        restoreTournamentsFromPersistedCache();
        if (hubState.tournamentsCache.length) scheduleHubTournamentsRender();
      }
    })
    .catch((err) => {
      console.warn("prefetchHubTournamentsCache:", err?.code || err);
    });
}

/** 허브 부트 직후 sessionStorage 목록으로 즉시 카드 표시 */
export function seedHubTournamentsFromSessionCache(options = {}) {
  if (options.todayOnly) {
    const cached = readHubTournamentsTodayCache();
    if (!cached?.length) return false;
    hubState.tournamentsCache = sortTournaments(cached);
  } else if (!restoreTournamentsFromPersistedCache()) return false;
  hubState.tournamentsListReady = true;
  return true;
}

export async function loadTournaments(options = {}) {
  const forceServer = options.forceServer === true;
  try {
    const col = collection(db, "tournaments");

    if (forceServer && !isFirestoreQuotaCoolingDown()) {
      try {
        const serverSnap = await getDocsFromServer(col);
        applyTournamentsSnap(serverSnap);
        hubState.tournamentsListReady = true;
        hubState.tournamentsBootstrapping = false;
        return hubState.tournamentsCache;
      } catch (err) {
        noteFirestoreQuotaExceeded(err);
        console.warn("loadTournaments forceServer:", err?.code || err);
      }
    }

    const cacheSnap = await getDocs(col);
    if (!cacheSnap.empty) {
      applyTournamentsSnap(cacheSnap);
      hubState.tournamentsListReady = true;
      hubState.tournamentsBootstrapping = false;
      if (cacheSnap.metadata?.fromCache && !isFirestoreQuotaCoolingDown()) {
        void refreshTournamentsFromServer();
      }
      return hubState.tournamentsCache;
    }

    if (!isFirestoreQuotaCoolingDown()) {
      try {
        const serverSnap = await getDocsFromServer(col);
        applyTournamentsSnap(serverSnap);
      } catch (err) {
        noteFirestoreQuotaExceeded(err);
        console.warn("loadTournaments server:", err?.code || err);
        if (!hubState.tournamentsCache.length) restoreTournamentsFromPersistedCache();
      }
    } else if (!hubState.tournamentsCache.length) {
      restoreTournamentsFromPersistedCache();
    }
    hubState.tournamentsListReady = true;
    hubState.tournamentsBootstrapping = false;
    return hubState.tournamentsCache;
  } catch (err) {
    console.error("loadTournaments error:", err);
    hubState.tournamentsListReady = true;
    hubState.tournamentsBootstrapping = false;
    if (hubState.tournamentsCache.length) return hubState.tournamentsCache;
    if (restoreTournamentsFromPersistedCache()) return hubState.tournamentsCache;
    return hubState.tournamentsCache;
  }
}
