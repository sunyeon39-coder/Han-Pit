/**
 * 통합 배치도 Seat 테두리 색 — 같은 이벤트(카드 ID)면 어느 관리자 화면에서든 같은 색.
 *
 * 예전엔 (카드 문서 ID + Box) 조합마다, 각 브라우저가 "처음 본 순서"대로 색을 나눠 줘서
 *  - 관리자마다 같은 카드의 색이 달랐고
 *  - 같은 카드라도 날짜별 카드 문서(2026-12-08~카드~Box)나 Box 가 다르면 다른 색이 됐다.
 * 이제는 날짜·Box 를 빼고 카드 ID 로만 묶고, 배치도에 있는 카드 ID 를 정렬한 순서로 색을 정한다
 * (모든 관리자가 같은 Seat 목록을 보므로 같은 색이 나온다). 카드가 10개를 넘으면 색이 다시 돈다.
 */
import { getEventCardIdFromRecord } from "../shared/tournament-event-instance.js";
import { isUnassignedSeat } from "./unassigned-seat.js";

export const EVENT_BOX_PALETTE_COUNT = 10;

/** Seat → 색 묶음 키(카드 ID). 날짜 인스턴스 문서 ID 면 카드 ID 만 뽑는다 */
export function getSeatEventBoxKey(seat = {}) {
  if (isUnassignedSeat(seat)) return "";
  const eventId = String(seat.currentEventId || seat.mappedEventId || "").trim();
  if (!eventId) return "";
  return String(getEventCardIdFromRecord({ id: eventId }) || eventId).trim();
}

let sortedKeys = [];
let indexByKey = new Map();

/** 배치도 전체 Seat 로 카드 ID 목록을 정렬해 둔다(모든 관리자가 같은 결과) */
export function buildEventBoxPaletteMap(seats = []) {
  const keys = new Set();
  for (const seat of seats) {
    const key = getSeatEventBoxKey(seat);
    if (key) keys.add(key);
  }
  const next = [...keys].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (next.join("\u0001") !== sortedKeys.join("\u0001")) {
    sortedKeys = next;
    indexByKey = new Map(next.map((k, i) => [k, i % EVENT_BOX_PALETTE_COUNT]));
  }
  return indexByKey;
}

/** 목록에 없는 키(다른 화면 등)는 문자열 해시로 — 그래도 같은 카드면 항상 같은 색 */
function hashIndex(key) {
  let h = 0;
  for (let i = 0; i < key.length; i += 1) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return h % EVENT_BOX_PALETTE_COUNT;
}

export function getEventBoxPaletteClass(seat = {}) {
  if (isUnassignedSeat(seat)) return "is-unassigned"; // 회색 — 이벤트 미지정
  const key = getSeatEventBoxKey(seat);
  if (!key) return "eb-palette-0";
  const idx = indexByKey.has(key) ? indexByKey.get(key) : hashIndex(key);
  return `eb-palette-${idx}`;
}

/** 카드 문서 ID(+Box) → 팔레트 (index 배치도 등) */
export function getStableEventBoxPaletteClass(eventId = "", boxId = "") {
  void boxId;
  return getEventBoxPaletteClass({ currentEventId: String(eventId || "").trim() });
}
