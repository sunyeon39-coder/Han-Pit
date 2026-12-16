import { doc } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { GL } from "./state.js";

// 예전 import 경로 유지
export { buildGlobalSeatDocId, resolveSeatEventBox, captureSeatShellSnapshot, getGlobalSeatDocRef, getGlobalSeatDocRefs, resolveGlobalSeatDocRefForUndo, listGlobalSeatDocRefsBySeatId, resolveGlobalSeatFirestoreDoc, ensureGlobalSeatFirestoreDoc, parseGlobalSeatDocId, parseGlobalSeatDocIdParts, normalizeGlobalSeatFromFirestore, getGlobalSeatRowKey, dedupeGlobalSeats } from "./global-seat-doc-refs.js";
export { timerClass, fmtElapsed, getSeatConfirmHighlightState, resolveSeatSwapDisplay, seatMatchesPreviousPerson, isPersonInPostSwapGrace } from "./seat-timing.js";

export { getIsAdmin, canManageTournament } from "../shared/auth-helpers.js";
export { escapeHtml } from "../shared/dom-utils.js";

export function seatCanvasDigitsOnly(label, no) {
  const l = String(label ?? "").trim();
  if (l) return l;
  const nStr = no != null && no !== "" ? String(no).trim() : "";
  if (nStr) return nStr;
  return "—";
}

/** 패널 Seat순: 화면 SEAT 뱃지(라벨·no) 숫자 인식 오름차순 */
export function compareSeatsByCanvasLabel(a = {}, b = {}) {
  const la = seatCanvasDigitsOnly(a.label, a.no);
  const lb = seatCanvasDigitsOnly(b.label, b.no);
  const cmp = la.localeCompare(lb, undefined, { numeric: true, sensitivity: "base" });
  if (cmp !== 0) return cmp;
  return (a.order ?? a.no ?? 0) - (b.order ?? b.no ?? 0);
}

export function isEmptyPerson(name = "") {
  const v = String(name || "").trim();
  return !v || v === "비어있음";
}

export function makeUid(prefix = "id") {
  return `${prefix}_${Math.random().toString(36).slice(2, 9)}_${Date.now().toString(36)}`;
}

export function isValidSeatLabel(label = "") {
  const value = String(label || "").trim();
  return /^[A-Za-z0-9][A-Za-z0-9 _-]{0,15}$/.test(value);
}

export function isValidLayoutRouteIdPart(id = "") {
  const value = String(id || "").trim();
  return !!value && !value.includes("/") && !value.includes("__");
}

export function looksLikeDisplayTitleNotId(id = "") {
  const value = String(id || "").trim();
  if (!value) return false;
  if (/[가-힣ㄱ-ㅎㅏ-ㅣ]/.test(value) && !/[A-Za-z0-9]/.test(value)) return true;
  return false;
}

export function getProjectionDocId(eventId = "", boxId = "") {
  return `${String(eventId || "").trim()}__${String(boxId || "").trim()}`;
}

export function getAttendanceDocId(tid = "", uid = "") {
  return `${String(tid || "").trim()}__${String(uid || "").trim()}`;
}

export function getAttendanceRef(db, tid = "", uid = "") {
  return doc(db, "dealer_attendance", getAttendanceDocId(tid, uid));
}

export function getSeatPosition(index = 0) {
  const col = index % 6;
  const row = Math.floor(index / 6);
  return { x: 28 + col * 150, y: 28 + row * 120 };
}

export function toMillis(v) {
  if (!v) return 0;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return 0;
    if (v <= 0) return 0;
    return v < 1e11 ? Math.floor(v * 1000) : Math.floor(v);
  }
  if (v instanceof Date) return v.getTime();
  if (typeof v?.toMillis === "function") return Number(v.toMillis()) || 0;
  if (typeof v?.seconds === "number") return v.seconds * 1000 + Math.floor((v.nanoseconds || 0) / 1e6);
  if (typeof v === "string") {
    const t = v.trim();
    if (!t) return 0;
    const n = Number(t);
    if (Number.isFinite(n) && n > 0) {
      return n < 1e11 ? Math.floor(n * 1000) : Math.floor(n);
    }
    const parsed = Date.parse(t);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e11 ? Math.floor(n * 1000) : Math.floor(n);
}

export function getSeatById(seatId = "") {
  const id = String(seatId || "").trim();
  if (!id) return null;
  return GL.globalSeats.find((s) => String(s.seatId || "").trim() === id) || null;
}

/** 모바일·시간순 정렬·타이머용 — seatedAt 없으면 updatedAt 보조 */
export function getGlobalSeatSeatedAtMs(seat = {}) {
  if (isEmptyPerson(String(seat.person || "").trim())) return 0;
  const seated = toMillis(seat.seatedAt);
  if (seated > 0) return seated;
  const updated = toMillis(seat.updatedAt);
  if (updated > 0) return updated;
  return 0;
}

/** 점유 Seat: 앉은 시각 오래된 순(위), 빈 Seat: 아래에서 라벨순 */
export function compareGlobalSeatsBySeatedTimeOldest(a = {}, b = {}) {
  const aOccupied = !isEmptyPerson(String(a.person || "").trim());
  const bOccupied = !isEmptyPerson(String(b.person || "").trim());
  if (aOccupied !== bOccupied) return aOccupied ? -1 : 1;
  if (!aOccupied && !bOccupied) return compareSeatsByCanvasLabel(a, b);
  const aTime = getGlobalSeatSeatedAtMs(a);
  const bTime = getGlobalSeatSeatedAtMs(b);
  if (aTime !== bTime) return aTime - bTime;
  return compareSeatsByCanvasLabel(a, b);
}
