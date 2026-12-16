/** global_seats 문서 — 문서 ID 만들기·풀기, 문서 찾기/만들기, Firestore 값 → 화면용 좌석, 중복 좌석 정리 (utils.js 에서 분리) */
import { db } from "../firebase.js";
import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  where
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { GL } from "./state.js";
import { isFirestoreQuotaCoolingDown, noteFirestoreQuotaExceeded } from "../shared/firestore-quota-guard.js";
import { isEmptyPerson, getProjectionDocId } from "./utils.js";

export function buildGlobalSeatDocId(eventId = "", boxId = "", seatId = "") {
  return `${String(eventId || "").trim()}__${String(boxId || "").trim()}__${String(seatId || "").trim()}`;
}

export function resolveSeatEventBox(seat = {}) {
  const eventId = String(seat?.currentEventId || seat?.mappedEventId || "").trim();
  const boxId = String(seat?.boxId || "").trim();
  return { eventId, boxId };
}

export function captureSeatShellSnapshot(seat = {}, seatData = {}) {
  const data = seatData && typeof seatData === "object" ? seatData : {};
  const hint = seat && typeof seat === "object" ? seat : {};
  const seatId = String(hint.seatId || data.seatId || "").trim();
  const label = String(hint.label ?? data.label ?? hint.no ?? data.no ?? seatId).trim();
  const order = Number(hint.order ?? data.order ?? hint.no ?? data.no ?? 0) || 0;

  return {
    seatId,
    label,
    no: Number(hint.no ?? data.no ?? order) || order,
    order,
    x: Number(hint.x ?? data.x ?? 0) || 0,
    y: Number(hint.y ?? data.y ?? 0) || 0,
    currentEventId: String(
      hint.currentEventId || hint.mappedEventId || data.currentEventId || data.mappedEventId || ""
    ).trim(),
    mappedEventId: String(hint.mappedEventId || data.mappedEventId || data.currentEventId || "").trim(),
    boxId: String(hint.boxId || data.boxId || "").trim(),
    tournamentId: String(hint.tournamentId || data.tournamentId || GL.tournamentId || "").trim()
  };
}

/** realtime __firestoreDocId 우선 — currentEventId만 있을 때 mappedEventId 불일치로 문서를 못 찾는 경우 방지 */
export function getGlobalSeatDocRef(seat = {}, tournamentId = "") {
  const tid = String(tournamentId || "").trim();
  const sid = String(seat?.seatId || "").trim();
  if (!tid || !sid) return null;

  const cachedId = String(seat?.__firestoreDocId || "").trim();
  if (cachedId) {
    return doc(db, "tournaments", tid, "global_seats", cachedId);
  }

  const { eventId, boxId } = resolveSeatEventBox(seat);
  if (!eventId || !boxId) return null;

  return doc(db, "tournaments", tid, "global_seats", buildGlobalSeatDocId(eventId, boxId, sid));
}

/** 좌석 수정 직후 문서 ID가 바뀐 경우를 대비한 후보 ref 목록 */
export function getGlobalSeatDocRefs(seat = {}, tournamentId = "", fallbackPairs = []) {
  const tid = String(tournamentId || "").trim();
  const sid = String(seat?.seatId || "").trim();
  if (!tid || !sid) return [];

  const refs = [];
  const seen = new Set();
  const pushRef = (docId = "") => {
    const id = String(docId || "").trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    refs.push(doc(db, "tournaments", tid, "global_seats", id));
  };

  const cachedId = String(seat?.__firestoreDocId || "").trim();
  if (cachedId) pushRef(cachedId);

  const { eventId, boxId } = resolveSeatEventBox(seat);
  if (eventId && boxId) {
    pushRef(buildGlobalSeatDocId(eventId, boxId, sid));
  }

  for (const pair of fallbackPairs || []) {
    const e = String(pair?.eventId || "").trim();
    const b = String(pair?.boxId || "").trim();
    if (!e || !b) continue;
    pushRef(buildGlobalSeatDocId(e, b, sid));
  }

  return refs;
}

/** undo/redo payload → global_seats 문서 ref (캐시 doc id 우선) */
export function resolveGlobalSeatDocRefForUndo(
  payload = {},
  tournamentId = "",
  seatHint = null
) {
  const tid = String(tournamentId || "").trim();
  const seatId = String(payload.targetSeatId || payload.seatId || seatHint?.seatId || "").trim();
  const seat =
    seatHint ||
    (seatId ? GL.globalSeats.find((s) => String(s.seatId || "").trim() === seatId) : null);

  const firestoreDocId = String(
    payload.firestoreDocId || seat?.__firestoreDocId || ""
  ).trim();
  if (tid && firestoreDocId) {
    return doc(db, "tournaments", tid, "global_seats", firestoreDocId);
  }

  if (seat && tid) {
    const ref = getGlobalSeatDocRef(seat, tid);
    if (ref) return ref;
  }

  const eventId = String(payload.eventId || "").trim();
  const boxId = String(payload.boxId || "").trim();
  if (tid && eventId && boxId && seatId) {
    return doc(db, "tournaments", tid, "global_seats", buildGlobalSeatDocId(eventId, boxId, seatId));
  }

  return null;
}

/** 동일 seatId 로 남은 중복 global_seats 문서 (이벤트 이동 시 고아 문서 정리) */
export async function listGlobalSeatDocRefsBySeatId(tournamentId = "", seatId = "") {
  const tid = String(tournamentId || "").trim();
  const sid = String(seatId || "").trim();
  if (!tid || !sid) return [];

  try {
    const qs = await getDocs(
      query(
        collection(db, "tournaments", tid, "global_seats"),
        where("seatId", "==", sid),
        limit(50)
      )
    );
    return qs.docs.map((d) => ({
      ref: d.ref,
      id: d.id,
      data: d.data() || {}
    }));
  } catch (err) {
    console.warn("listGlobalSeatDocRefsBySeatId error:", err?.code || err);
    return [];
  }
}

/** Firestore global_seats 문서 조회 — doc id 후보 + seatId 쿼리 */
export async function resolveGlobalSeatFirestoreDoc(
  seat = {},
  tournamentId = "",
  fallbackPairs = []
) {
  const tid = String(tournamentId || "").trim();
  const sid = String(seat?.seatId || "").trim();
  if (!tid || !sid) return null;

  const cachedId = String(seat?.__firestoreDocId || "").trim();
  if (cachedId) {
    const cachedRef = doc(db, "tournaments", tid, "global_seats", cachedId);
    try {
      const snap = await getDoc(cachedRef);
      if (snap.exists()) {
        return { ref: cachedRef, snap, data: snap.data() || {}, docId: snap.id };
      }
    } catch (err) {
      console.warn("resolveGlobalSeatFirestoreDoc cached getDoc:", err?.code || err);
    }
  }

  const refs = getGlobalSeatDocRefs(seat, tid, fallbackPairs);
  for (const ref of refs) {
    if (cachedId && String(ref.path || "").endsWith(`/${cachedId}`)) continue;
    try {
      const snap = await getDoc(ref);
      if (snap.exists()) {
        return { ref, snap, data: snap.data() || {}, docId: snap.id };
      }
    } catch (err) {
      noteFirestoreQuotaExceeded(err);
      console.warn("resolveGlobalSeatFirestoreDoc getDoc:", err?.code || err);
    }
  }

  if (isFirestoreQuotaCoolingDown()) return null;

  try {
    const qs = await getDocs(
      query(
        collection(db, "tournaments", tid, "global_seats"),
        where("seatId", "==", sid),
        limit(20)
      )
    );
    if (!qs.empty) {
      const pick =
        qs.docs.find((d) => {
          const data = d.data() || {};
          const { eventId, boxId } = resolveSeatEventBox(seat);
          const e = String(data.currentEventId || data.mappedEventId || "").trim();
          const b = String(data.boxId || "").trim();
          return !eventId || !boxId || (e === eventId && b === boxId);
        }) || qs.docs[0];
      return {
        ref: pick.ref,
        snap: pick,
        data: pick.data() || {},
        docId: pick.id
      };
    }
  } catch (err) {
    console.warn("resolveGlobalSeatFirestoreDoc query:", err?.code || err);
  }

  return null;
}

/** 메모리에만 있는 좌석이면 Firestore 문서를 복구(merge) */
export async function ensureGlobalSeatFirestoreDoc(
  seat = {},
  tournamentId = "",
  fallbackPairs = []
) {
  const found = await resolveGlobalSeatFirestoreDoc(seat, tournamentId, fallbackPairs);
  if (found) return found;

  const tid = String(tournamentId || "").trim();
  const sid = String(seat?.seatId || "").trim();
  const { eventId, boxId } = resolveSeatEventBox(seat);
  if (!tid || !sid || !eventId || !boxId) return null;

  const docId = buildGlobalSeatDocId(eventId, boxId, sid);
  const ref = doc(db, "tournaments", tid, "global_seats", docId);
  const now = Date.now();
  const person = String(seat.person || "비어있음").trim();

  await setDoc(
    ref,
    {
      seatId: sid,
      label: String(seat.label ?? seat.no ?? sid).trim(),
      no: Number(seat.no || 0) || 0,
      order: Number(seat.order || 0) || 0,
      x: Number(seat.x || 0) || 0,
      y: Number(seat.y || 0) || 0,
      person,
      personUid: String(seat.personUid || "").trim(),
      personEmail: String(seat.personEmail || "").trim(),
      seatedAt: seat.seatedAt ?? null,
      status: isEmptyPerson(person) ? "empty" : "occupied",
      tournamentId: tid,
      mappedEventId: eventId,
      currentEventId: eventId,
      boxId,
      sourceLayoutDocId: getProjectionDocId(eventId, boxId),
      updatedAt: now,
      updatedAtServer: serverTimestamp()
    },
    { merge: true }
  );

  const data = {
    seatId: sid,
    label: String(seat.label ?? seat.no ?? sid).trim(),
    currentEventId: eventId,
    mappedEventId: eventId,
    boxId
  };
  return { ref, snap: null, data, docId };
}

/** global_seats 문서 ID → eventId / boxId (eventId에 __ 없음 가정) */
export function parseGlobalSeatDocId(docId = "", seatId = "") {
  const id = String(docId || "").trim();
  const sid = String(seatId || "").trim();
  if (!id || !sid) return null;
  const suffix = `__${sid}`;
  if (!id.endsWith(suffix)) return null;
  const rest = id.slice(0, -suffix.length);
  const sep = rest.lastIndexOf("__");
  if (sep < 0) return null;
  const eventId = rest.slice(0, sep).trim();
  const boxId = rest.slice(sep + 2).trim();
  if (!eventId || !boxId) return null;
  return { eventId, boxId };
}

/** global_seats 문서 ID만으로 eventId / boxId / seatId 추출 */
export function parseGlobalSeatDocIdParts(docId = "") {
  const id = String(docId || "").trim();
  if (!id) return null;
  const parts = id.split("__");
  if (parts.length < 3) return null;
  const seatId = String(parts[parts.length - 1] || "").trim();
  const boxId = String(parts[parts.length - 2] || "").trim();
  const eventId = parts.slice(0, -2).join("__").trim();
  if (!eventId || !boxId || !seatId) return null;
  return { eventId, boxId, seatId };
}

export function normalizeGlobalSeatFromFirestore(data = {}, docId = "") {
  const firestoreDocId = String(docId || data.__firestoreDocId || "").trim();
  const row = { ...(data || {}) };
  if (firestoreDocId) row.__firestoreDocId = firestoreDocId;

  let seatId = String(row.seatId || row.id || "").trim();
  const parsedFromDoc = firestoreDocId ? parseGlobalSeatDocIdParts(firestoreDocId) : null;
  if (!seatId && parsedFromDoc?.seatId) seatId = parsedFromDoc.seatId;
  if (seatId) row.seatId = seatId;

  if (parsedFromDoc) {
    if (!String(row.currentEventId || "").trim()) row.currentEventId = parsedFromDoc.eventId;
    if (!String(row.mappedEventId || "").trim()) row.mappedEventId = parsedFromDoc.eventId;
    if (!String(row.boxId || "").trim()) row.boxId = parsedFromDoc.boxId;
  }

  if (!String(row.person || "").trim()) row.person = "비어있음";
  row.seatHistory = Array.isArray(row.seatHistory)
    ? row.seatHistory.filter((item) => item && typeof item === "object")
    : [];
  return row;
}

export function getGlobalSeatRowKey(seat = {}) {
  const sid = String(seat?.seatId || "").trim();
  if (sid) return sid;
  return String(seat?.__firestoreDocId || "").trim();
}

export function dedupeGlobalSeats(seats = []) {
  const seen = new Set();
  const out = [];
  for (const raw of seats || []) {
    const row = normalizeGlobalSeatFromFirestore(raw, raw?.__firestoreDocId);
    const key =
      String(row.__firestoreDocId || "").trim() ||
      String(row.seatId || "").trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(row);
  }
  return out;
}
