import { db } from "../firebase.js";
import {
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  where,
  setDoc,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { GL } from "./state.js";
import { getProjectionDocId, isEmptyPerson } from "./utils.js";
import { getEventCardIdFromRecord } from "../shared/tournament-event-instance.js";

const tournamentEventTitleCache = new Map();
const layoutValidationCache = new Map();
const layoutShellEnsureTimers = new Map();
const LAYOUT_VALIDATION_TTL_MS = 45000;

import { isUnassignedEventBox } from "./unassigned-seat.js";

function layoutEventKey(eventId = "", boxId = "") {
  return `${String(eventId || "").trim()}__${String(boxId || "").trim()}`;
}

export function invalidateLayoutValidationCache(eventId = "", boxId = "") {
  layoutValidationCache.delete(layoutEventKey(eventId, boxId));
}

/** assign 등 빈번한 경로에서 layout_events getDoc 폭주 방지 */
export function scheduleEnsureLayoutEventShellDebounced(eventId = "", boxId = "") {
  if (isUnassignedEventBox(eventId, boxId)) return; // 이벤트 미지정 Seat — 배치도 문서 없음
  const e = String(eventId || "").trim();
  const b = String(boxId || "").trim();
  if (!e || !b) return;
  const key = layoutEventKey(e, b);
  if (layoutShellEnsureTimers.has(key)) return;
  layoutShellEnsureTimers.set(
    key,
    setTimeout(() => {
      layoutShellEnsureTimers.delete(key);
      void ensureLayoutEventShellForGlobalOps(e, b);
    }, 2500)
  );
}

export async function resolveTournamentEventTitle(eventId = "") {
  const eid = String(eventId || "").trim();
  if (!eid || !GL.tournamentId) return eid || "이벤트";
  const key = `${GL.tournamentId}\t${eid}`;
  if (tournamentEventTitleCache.has(key)) return tournamentEventTitleCache.get(key);
  try {
    const snap = await getDoc(doc(db, "tournaments", GL.tournamentId, "events", eid));
    const title = snap.exists() ? String((snap.data() || {}).title || "").trim() : "";
    const label = title || eid;
    tournamentEventTitleCache.set(key, label);
    return label;
  } catch (err) {
    console.error("resolveTournamentEventTitle error:", err);
    tournamentEventTitleCache.set(key, eid);
    return eid;
  }
}

/** 배치 알림용 — tournaments/.../events 의 cardId (없으면 문서 ID에서 파싱). */
export async function resolveTournamentEventCardId(eventId = "") {
  const eid = String(eventId || "").trim();
  const fallback = getEventCardIdFromRecord({ id: eid }) || eid || "이벤트";
  if (!eid || !GL.tournamentId) return fallback;
  const key = `${GL.tournamentId}\tcard\t${eid}`;
  if (tournamentEventTitleCache.has(key)) return tournamentEventTitleCache.get(key);
  try {
    const snap = await getDoc(doc(db, "tournaments", GL.tournamentId, "events", eid));
    const data = snap.exists() ? snap.data() || {} : {};
    const label = getEventCardIdFromRecord({ id: eid, cardId: data.cardId }) || fallback;
    tournamentEventTitleCache.set(key, label);
    return label;
  } catch (err) {
    console.error("resolveTournamentEventCardId error:", err);
    tournamentEventTitleCache.set(key, fallback);
    return fallback;
  }
}

export function hasGlobalSeatForEventBox(eventId = "", boxId = "", seatId = "") {
  const e = String(eventId || "").trim();
  const b = String(boxId || "").trim();
  const sid = String(seatId || "").trim();
  if (!e || !b) return false;
  return GL.globalSeats.some((s) => {
    const eid = String(s.currentEventId || s.mappedEventId || "").trim();
    const bx = String(s.boxId || "").trim();
    const matchEb = eid === e && bx === b;
    if (!matchEb) return false;
    if (!sid) return true;
    return String(s.seatId || "").trim() === sid;
  });
}

function isSeatInLayoutEventDoc(data = {}, seatId = "") {
  const sid = String(seatId || "").trim();
  if (!sid) return false;
  const seats = Array.isArray(data.seats) ? data.seats : [];
  return seats.some((s) => {
    const id = String(s?.id || s?.seatId || "").trim();
    return id === sid;
  });
}

async function eventExistsInCurrentTournament(eventId = "") {
  const eid = String(eventId || "").trim();
  if (!eid || !GL.tournamentId) return false;
  try {
    const snap = await getDoc(doc(db, "tournaments", GL.tournamentId, "events", eid));
    return snap.exists();
  } catch (err) {
    console.warn("eventExistsInCurrentTournament:", err?.code || err);
    return false;
  }
}

/** layout_events 키(event__box)는 대회 간 공유될 수 있음 — 현재 대회 문맥이면 tournamentId 갱신 */
async function reconcileLayoutEventTournamentId(ref, data = {}, eventId = "", boxId = "") {
  const docTid = String(data.tournamentId || "").trim();
  if (!GL.tournamentId || !docTid || docTid === GL.tournamentId) return true;

  const canReassign =
    hasGlobalSeatForEventBox(eventId, boxId) ||
    (await eventExistsInCurrentTournament(eventId));

  if (!canReassign) return false;

  try {
    await setDoc(
      ref,
      {
        tournamentId: GL.tournamentId,
        updatedAt: Date.now(),
        updatedAtServer: serverTimestamp()
      },
      { merge: true }
    );
    return true;
  } catch (err) {
    console.error("reconcileLayoutEventTournamentId error:", err);
    return false;
  }
}

/** layout_events 스텁이 없거나 nextSeatNo가 비어 있을 때 통합 배치도 작업이 막히지 않도록 보장 */
export async function ensureLayoutEventShellForGlobalOps(eventId = "", boxId = "") {
  if (isUnassignedEventBox(eventId, boxId)) return; // 이벤트 미지정 Seat — 배치도 문서 없음
  const e = String(eventId || "").trim();
  const b = String(boxId || "").trim();
  if (!e || !b || !GL.tournamentId) return;

  const ref = doc(db, "layout_events", getProjectionDocId(e, b));
  let snap;
  try {
    snap = await getDoc(ref);
  } catch (err) {
    console.error("ensureLayoutEventShellForGlobalOps getDoc error:", err);
    return;
  }

  const data = snap.exists() ? snap.data() || {} : {};
  const hasNextNo = typeof data.nextSeatNo === "number" && Number.isFinite(data.nextSeatNo);
  const hasNextOrder = typeof data.nextSeatOrder === "number" && Number.isFinite(data.nextSeatOrder);
  const seats = Array.isArray(data.seats) ? data.seats : [];

  if (snap.exists() && hasNextNo && hasNextOrder) {
    const docTid = String(data.tournamentId || "").trim();
    if (GL.tournamentId && docTid && docTid !== GL.tournamentId) {
      const ok = await reconcileLayoutEventTournamentId(ref, data, e, b);
      if (!ok) return;
    } else if (!docTid) {
      try {
        await setDoc(
          ref,
          { tournamentId: GL.tournamentId, updatedAt: Date.now(), updatedAtServer: serverTimestamp() },
          { merge: true }
        );
      } catch (err) {
        console.error("ensureLayoutEventShellForGlobalOps patch tournamentId error:", err);
      }
    }
    return;
  }

  try {
    await setDoc(
      ref,
      {
        version: 2,
        tournamentId: GL.tournamentId,
        eventId: e,
        boxId: b,
        nextSeatNo: hasNextNo ? data.nextSeatNo : 1,
        nextSeatOrder: hasNextOrder ? data.nextSeatOrder : 1,
        seats,
        updatedAt: Date.now(),
        updatedAtServer: serverTimestamp()
      },
      { merge: true }
    );
  } catch (err) {
    console.error("ensureLayoutEventShellForGlobalOps setDoc error:", err);
  }
}

export async function validateLayoutEventForGlobalOps(eventId = "", boxId = "", opts = {}) {
  if (isUnassignedEventBox(eventId, boxId)) return { ok: true };
  const e = String(eventId || "").trim();
  const b = String(boxId || "").trim();
  if (!e || !b) {
    return { ok: false, message: "eventId와 boxId가 필요합니다." };
  }

  const requireSeatId = String(opts.requireSeatId || "").trim();
  const trustGlobalSeats = opts.trustGlobalSeats !== false;
  const cacheKey = layoutEventKey(e, b);
  const cached = layoutValidationCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < LAYOUT_VALIDATION_TTL_MS && (!requireSeatId || cached.ok)) {
    return { ok: cached.ok, message: cached.message };
  }

  if (opts.allowSeatMigration) {
    scheduleEnsureLayoutEventShellDebounced(e, b);
    const result = { ok: true };
    layoutValidationCache.set(cacheKey, { ...result, ts: Date.now() });
    return result;
  }

  if (trustGlobalSeats && hasGlobalSeatForEventBox(e, b, requireSeatId || "")) {
    scheduleEnsureLayoutEventShellDebounced(e, b);
    const result = { ok: true };
    layoutValidationCache.set(cacheKey, { ...result, ts: Date.now() });
    return result;
  }

  if (opts.ensureShell) {
    await ensureLayoutEventShellForGlobalOps(e, b);
  }

  let snap;
  try {
    snap = await getDoc(doc(db, "layout_events", getProjectionDocId(e, b)));
  } catch (err) {
    console.error("validateLayoutEventForGlobalOps getDoc error:", err);
    return { ok: false, message: "layout_events 확인 중 오류가 났습니다." };
  }

  if (!snap.exists()) {
    if (trustGlobalSeats && hasGlobalSeatForEventBox(e, b, requireSeatId || "")) {
      scheduleEnsureLayoutEventShellDebounced(e, b);
      const result = { ok: true };
      layoutValidationCache.set(cacheKey, { ...result, ts: Date.now() });
      return result;
    }
    return {
      ok: false,
      message: `event ${e} / box ${b} 는 layout_events에 없습니다.\n\n※ index「카드 관리」에서 이 카드 ID·Box ID로 카드를 저장하면 자동으로 생성됩니다. 값이 카드와 다르지 않은지 확인해 주세요.`
    };
  }

  const data = snap.data() || {};
  const docTid = String(data.tournamentId || "").trim();
  if (docTid && GL.tournamentId && docTid !== GL.tournamentId) {
    const ref = doc(db, "layout_events", getProjectionDocId(e, b));
    const reconciled = await reconcileLayoutEventTournamentId(ref, data, e, b);
    if (!reconciled) {
      return { ok: false, message: "이 event/box는 현재 대회와 연결되어 있지 않습니다." };
    }
  }

  const hasNextNo = typeof data.nextSeatNo === "number" && Number.isFinite(data.nextSeatNo);
  const hasNextOrder = typeof data.nextSeatOrder === "number" && Number.isFinite(data.nextSeatOrder);
  if (!hasNextNo && !hasNextOrder) {
    if (trustGlobalSeats && hasGlobalSeatForEventBox(e, b)) {
      scheduleEnsureLayoutEventShellDebounced(e, b);
      const result = { ok: true };
      layoutValidationCache.set(cacheKey, { ...result, ts: Date.now() });
      return result;
    }
    return {
      ok: false,
      message: `event ${e} / box ${b} 는 layout에서 저장된 구성이 아닙니다. index·layout에서 실제 박스를 연 뒤 저장해 주세요.`
    };
  }

  if (requireSeatId) {
    const inLayoutDoc = isSeatInLayoutEventDoc(data, requireSeatId);
    const inGlobal = trustGlobalSeats && hasGlobalSeatForEventBox(e, b, requireSeatId);
    if (!inLayoutDoc && !inGlobal) {
      return {
        ok: false,
        message: "이 Seat은 배치도에 등록된 좌석이 아닙니다. 잠시 후 다시 시도하거나, layout에서 해당 Seat이 있는지 확인하세요."
      };
    }
  }

  const result = { ok: true };
  layoutValidationCache.set(cacheKey, { ...result, ts: Date.now() });
  return result;
}

export async function syncLayoutProjection(eventId = "", boxId = "") {
  if (isUnassignedEventBox(eventId, boxId)) return; // 이벤트 미지정 Seat — 배치도 문서 없음
  const e = String(eventId || "").trim();
  const b = String(boxId || "").trim();
  if (!e || !b || !GL.tournamentId) return;

  const layoutDocId = getProjectionDocId(e, b);
  // 이 함수는 layout_events/{eventId__boxId} 의 seats 배열을 "통째로" 덮어쓴다(merge:true여도
  // 배열 필드 자체는 부분 병합이 안 되고 완전히 교체됨). 예전엔 로컬 캐시(GL.globalSeats)를
  // 먼저 쓰고, 로컬에 이 박스의 좌석이 "하나도" 없을 때만 서버에서 다시 읽어왔다 — 그런데
  // 좌석 생성·이동·배치 도중 실시간 스냅샷 경합 등으로 로컬 상태가 "일부만" 빠진 경우(전부가
  // 아니라 한두 개만 없는 경우)엔 이 안전장치가 걸리지 않아서, 실제로는 존재하는 좌석이
  // layout_events 에서 통째로 지워져 버렸다 — layout.html 박스 편집 화면에서 좌석이
  // "사라지는" 사고의 원인. 그래서 로컬 캐시를 신뢰하지 않고 항상 서버에서 이 박스의
  // 진짜 좌석 목록을 다시 읽어온 뒤에만 덮어쓴다.
  let liveRows;
  try {
    const q = query(
      collection(db, "tournaments", GL.tournamentId, "global_seats"),
      where("sourceLayoutDocId", "==", layoutDocId)
    );
    const snap = await getDocs(q);
    liveRows = snap.docs.map((d) => d.data() || {});
  } catch (err) {
    console.error("syncLayoutProjection getDocs error:", err);
    // 서버에서 진짜 목록을 못 읽었으면 아예 쓰지 않는다 — 불완전할 수 있는 로컬 상태로
    // seats 배열을 덮어써서 실제 좌석을 지우는 것보다, 이번 동기화를 건너뛰는 게 안전하다.
    return;
  }

  const seats = liveRows
    .filter((s) => {
      const eid = String(s.currentEventId || s.mappedEventId || "").trim();
      return eid === e && String(s.boxId || "").trim() === b;
    })
    .sort((a, b2) => Number(a.order || 0) - Number(b2.order || 0))
    .map((s) => ({
      id: String(s.seatId || "").trim(),
      label: String(s.label || "").trim(),
      no: Number(s.no || 0) || 0,
      order: Number(s.order || 0) || 0,
      person: isEmptyPerson(s.person) ? "비어있음" : String(s.person || "").trim(),
      personUid: String(s.personUid || "").trim(),
      personEmail: String(s.personEmail || "").trim(),
      seatedAt: s.seatedAt ? Number(s.seatedAt) : null,
      x: Number(s.x || 0) || 0,
      y: Number(s.y || 0) || 0
    }));

  await setDoc(
    doc(db, "layout_events", getProjectionDocId(e, b)),
    {
      version: 2,
      tournamentId: GL.tournamentId,
      eventId: e,
      boxId: b,
      seats,
      updatedAt: Date.now(),
      updatedAtServer: serverTimestamp()
    },
    { merge: true }
  );
}

const projectionSyncTimers = new Map();

/** 배치·비우기 직후 UI는 리스너에 맡기고 layout_events 동기화만 짧게 묶음 */
export function scheduleSyncLayoutProjection(eventId = "", boxId = "") {
  if (isUnassignedEventBox(eventId, boxId)) return; // 이벤트 미지정 Seat — 배치도 문서 없음
  const e = String(eventId || "").trim();
  const b = String(boxId || "").trim();
  if (!e || !b) return;
  const key = `${e}__${b}`;
  const prev = projectionSyncTimers.get(key);
  if (prev) clearTimeout(prev);
  projectionSyncTimers.set(
    key,
    setTimeout(() => {
      projectionSyncTimers.delete(key);
      void syncLayoutProjection(e, b).catch((err) => {
        console.error("scheduleSyncLayoutProjection error:", err);
      });
    }, 120)
  );
}
