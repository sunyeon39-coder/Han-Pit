import { db } from "../firebase.js";
import {
  collection,
  getDocs,
  getDocsFromServer,
  onSnapshot
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";

import { getTournamentId } from "./core-utils.js";
import { IX } from "./state.js";
import { normalizeEvents, buildSeatSummaryMap, buildSeatSummaryMapFromGlobalSeats } from "./event-cards-model.js";
import { getEventsCollectionRef } from "./event-cards-firestore-refs.js";
import { scheduleIndexCardsRender } from "./index-realtime-ui.js";
import {
  readIndexEventsLegacyCache,
  readIndexEventsPersistedCache,
  readIndexEventsTodayCache,
  writeIndexEventsSessionCache
} from "./index-events-session-cache.js";
import { applyIndexGlobalSeatsSnapshot } from "./dealer-attendance-realtime.js";
import { bootstrapIndexDealerOps } from "./index-ops-bootstrap.js";
import {
  isFirestoreQuotaCoolingDown,
  noteFirestoreQuotaExceeded
} from "../shared/firestore-quota-guard.js";

function eventsListSignature(events = []) {
  return (Array.isArray(events) ? events : [])
    .map((e) => String(e?.id || ""))
    .join("\0");
}

/** 서버가 직접 확인한 결과(캐시 아님) — 비어 있어도 그대로 믿는다 */
function isServerConfirmedSnap(snap) {
  return Boolean(snap) && snap.metadata?.fromCache === false;
}

function shouldSkipEmptyEventsSnapshot(snap, tournamentId = "") {
  if (!snap?.empty) return false;
  if (isServerConfirmedSnap(snap)) return false;

  const tid = String(tournamentId || getTournamentId() || "").trim();
  if (IX.events.length > 0) return true;
  if (tid && restoreIndexEventsFromPersistedCache(tid)) return true;
  // 빈 로컬 캐시는 건너뛰지 않음 — 서버 재조회(refreshEventsFromServer)가 필요함
  return false;
}

function restoreIndexEventsFromPersistedCache(tournamentId = "") {
  const tid = String(tournamentId || getTournamentId() || "").trim();
  if (!tid) return false;
  const cached = readIndexEventsPersistedCache(tid) || readIndexEventsLegacyCache(tid);
  if (!cached?.length) return false;
  IX.events = cached;
  return true;
}

function applyEventsSnap(snap, tournamentId = "") {
  const tid = String(tournamentId || getTournamentId() || "").trim();
  if (!snap || snap.empty) {
    // 관리자가 마지막 카드까지 지운 경우 — 서버 확인된 빈 목록이면 화면·저장된 목록 모두 비운다
    if (isServerConfirmedSnap(snap)) {
      IX.events = [];
      if (tid) writeIndexEventsSessionCache(tid, []);
      return IX.events;
    }
    if (snap?.metadata?.fromCache) {
      if (IX.events.length > 0) return IX.events;
      restoreIndexEventsFromPersistedCache(tid);
      return IX.events;
    }
    if (IX.events.length > 0) return IX.events;
    restoreIndexEventsFromPersistedCache(tid);
    return IX.events;
  }
  const next = normalizeEvents(snap.docs);
  if (!next.length && IX.events.length > 0) {
    restoreIndexEventsFromPersistedCache(tid);
    return IX.events;
  }
  IX.events = next;
  if (IX.events.length && tid) writeIndexEventsSessionCache(tid, IX.events);
  return IX.events;
}

let eventsServerFetch = null;

async function refreshEventsFromServer(tournamentId = "") {
  const tid = String(tournamentId || getTournamentId() || "").trim();
  if (!tid || isFirestoreQuotaCoolingDown()) return;
  if (eventsServerFetch) return eventsServerFetch;
  eventsServerFetch = refreshEventsFromServerOnce(tid).finally(() => {
    eventsServerFetch = null;
  });
  return eventsServerFetch;
}

/** 백그라운드 복귀·재연결 시 즉시 서버 기준 이벤트 목록으로 맞춤 */
export function refreshIndexEventsNow() {
  return refreshEventsFromServer(getTournamentId());
}

async function refreshEventsFromServerOnce(tid) {
  try {
    const serverSnap = await getDocsFromServer(getEventsCollectionRef(tid));
    applyEventsSnap(serverSnap, tid);
    scheduleIndexCardsRender({
      adminForm: IX.eventAdminModal?.classList.contains("show")
    });
  } catch (err) {
    noteFirestoreQuotaExceeded(err);
    console.warn("refreshEventsFromServer:", err?.code || err);
    if (!IX.events.length) restoreIndexEventsFromPersistedCache(tid);
  }
}

/** 허브→인덱스 직후 Firestore 응답 전 카드 목록 즉시 표시 */
export function seedIndexEventsFromSessionCache() {
  const tournamentId = getTournamentId();
  if (!tournamentId) return false;
  const cached = readIndexEventsTodayCache(tournamentId);
  if (!cached?.length) return false;
  IX.events = cached;
  return true;
}

/** 허브에서 대회 카드 hover 시 Firestore 캐시·sessionStorage 워밍 */
export function prefetchIndexEventsCache(tournamentId = "") {
  const tid = String(tournamentId || "").trim();
  if (!tid) return Promise.resolve();
  return getDocs(collection(db, "tournaments", tid, "events"))
    .then((snap) => {
      if (!snap.empty || isServerConfirmedSnap(snap)) {
        writeIndexEventsSessionCache(tid, normalizeEvents(snap.docs));
      }
    })
    .catch((err) => {
      console.warn("prefetchIndexEventsCache:", err?.code || err);
    });
}

export function upsertIndexEventInCache(event = {}, tournamentId = "") {
  const tid = String(tournamentId || getTournamentId() || "").trim();
  const id = String(event.id || "").trim();
  if (!tid || !id) return;
  const row = {
    id,
    cardId: String(event.cardId || "").trim(),
    boxId: String(event.boxId || "").trim(),
    date: String(event.date || "").trim(),
    title: String(event.title || id).trim(),
    start: String(event.start || "").trim(),
    close: String(event.close || "").trim()
  };
  const next = (IX.events || []).filter((e) => String(e.id || "") !== id);
  next.push(row);
  IX.events = next.sort((a, b) => {
    const da = String(a.date || "");
    const db = String(b.date || "");
    if (da !== db) return da.localeCompare(db);
    return String(a.start || "").localeCompare(String(b.start || ""));
  });
  writeIndexEventsSessionCache(tid, IX.events);
  scheduleIndexCardsRender({ adminForm: IX.eventAdminModal?.classList.contains("show") });
}

export function removeIndexEventFromCache(eventId = "", tournamentId = "") {
  const tid = String(tournamentId || getTournamentId() || "").trim();
  const id = String(eventId || "").trim();
  if (!tid || !id) return;
  IX.events = (IX.events || []).filter((e) => String(e.id || "") !== id);
  writeIndexEventsSessionCache(tid, IX.events);
  scheduleIndexCardsRender({ adminForm: IX.eventAdminModal?.classList.contains("show") });
}

export async function loadEvents(tournamentId = "", options = {}) {
  const tid = String(tournamentId || getTournamentId() || "").trim();
  const forceServer = options.forceServer === true;
  if (!tid) {
    restoreIndexEventsFromPersistedCache(getTournamentId());
    return;
  }
  try {
    if (forceServer && !isFirestoreQuotaCoolingDown()) {
      try {
        const serverSnap = await getDocsFromServer(getEventsCollectionRef(tid));
        applyEventsSnap(serverSnap, tid);
        // 서버가 비었다고 답했으면 그게 정답 — 아래 영구 캐시(지워진 카드 포함 가능)로 넘어가지 않는다
        return;
      } catch (err) {
        noteFirestoreQuotaExceeded(err);
        console.warn("loadEvents forceServer:", err?.code || err);
      }
    }

    const cacheSnap = await getDocs(getEventsCollectionRef(tid));
    if (!cacheSnap.empty) {
      applyEventsSnap(cacheSnap, tid);
      if (cacheSnap.metadata?.fromCache && !isFirestoreQuotaCoolingDown()) {
        void refreshEventsFromServer(tid);
      }
      return;
    }

    if (!isFirestoreQuotaCoolingDown()) {
      try {
        const serverSnap = await getDocsFromServer(getEventsCollectionRef(tid));
        applyEventsSnap(serverSnap, tid);
      } catch (err) {
        noteFirestoreQuotaExceeded(err);
        console.warn("loadEvents server:", err?.code || err);
        if (!IX.events.length) restoreIndexEventsFromPersistedCache(tid);
      }
    } else if (!IX.events.length) {
      restoreIndexEventsFromPersistedCache(tid);
    }
  } catch (err) {
    console.error("loadEvents error:", err);
    if (!IX.events.length) restoreIndexEventsFromPersistedCache(tid);
  } finally {
    scheduleIndexCardsRender({
      adminForm: IX.eventAdminModal?.classList.contains("show")
    });
  }
}

export function bindEventsRealtime(tournamentId = "") {
  if (IX.stopEventsWatch) {
    IX.stopEventsWatch();
    IX.stopEventsWatch = null;
  }

  const tid = String(tournamentId || getTournamentId() || "").trim();
  if (!tid) {
    console.warn("bindEventsRealtime: missing tournamentId, skip subscription");
    return;
  }

  IX.stopEventsWatch = onSnapshot(
    getEventsCollectionRef(tid),
    (snap) => {
      if (shouldSkipEmptyEventsSnapshot(snap, tid)) return;

      /* 영구 캐시 첫 스냅샷은 전날 데이터일 수 있음 — 보이는 목록이 있으면 서버 값을 바로 받아 덮음 */
      if (snap.metadata?.fromCache) {
        void refreshEventsFromServer(tid);
        if (IX.events.length) return;
      }

      const beforeSig = eventsListSignature(IX.events);
      applyEventsSnap(snap, tid);
      const afterSig = eventsListSignature(IX.events);

      if (snap?.empty && !IX.events.length) {
        void refreshEventsFromServer(tid);
        scheduleIndexCardsRender({
          adminForm: IX.eventAdminModal?.classList.contains("show")
        });
      }

      if (
        beforeSig === afterSig &&
        !snap?.empty &&
        !IX.eventAdminModal?.classList.contains("show")
      ) {
        return;
      }

      scheduleIndexCardsRender({
        adminForm: IX.eventAdminModal?.classList.contains("show")
      });
    },
    (err) => {
      console.error("bindEventsRealtime error:", err);
      if (!IX.events.length) restoreIndexEventsFromPersistedCache(tid);
      scheduleIndexCardsRender({
        adminForm: IX.eventAdminModal?.classList.contains("show")
      });
    }
  );
}

export function bindLayoutSeatSummaryRealtime(tournamentId = "") {
  if (IX.stopLayoutEventsWatch) {
    IX.stopLayoutEventsWatch();
    IX.stopLayoutEventsWatch = null;
  }

  const tid = String(tournamentId || getTournamentId() || "").trim();
  if (tid) {
    IX.dealerGlobalSeatsServerSynced = false;
    IX.stopLayoutEventsWatch = onSnapshot(
      collection(db, "tournaments", tid, "global_seats"),
      (snap) => {
        IX.seatSummaryMap = buildSeatSummaryMapFromGlobalSeats(snap.docs);
        applyIndexGlobalSeatsSnapshot(snap);
        scheduleIndexCardsRender({ light: true });
        if (snap.empty && snap.metadata?.fromCache && !IX.dealerGlobalSeats.length) {
          void bootstrapIndexDealerOps();
        }
      },
      (err) => {
        console.error("bindLayoutSeatSummaryRealtime(global) error:", err);
        void bootstrapIndexDealerOps();
      }
    );
    return;
  }

  IX.stopLayoutEventsWatch = onSnapshot(
    collection(db, "layout_events"),
    (snap) => {
      IX.seatSummaryMap = buildSeatSummaryMap(snap.docs);
      scheduleIndexCardsRender({ light: true });
    },
    (err) => {
      console.error("bindLayoutSeatSummaryRealtime(layout_events) error:", err);
    }
  );
}
