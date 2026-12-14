/** index 공통 보조 — 현재 대회 정보, 통합 배치도 주소 만들기 — main.js 에서 분리 */
import { getTournamentId } from "./core-utils.js";
import { buildEventInstanceDocId, normalizeEventCardDate } from "../shared/tournament-event-instance.js";
import { IX } from "./state.js";

export function resolveGlobalLayoutEventContext() {
  const selectedDocId = String(IX.eventCardSelect?.value || "").trim();
  const selected = selectedDocId
    ? IX.events.find((ev) => String(ev.id || "") === selectedDocId)
    : null;
  if (selected?.id && selected?.boxId) {
    return { eventId: selected.id, boxId: selected.boxId };
  }

  const cardId = String(IX.eventCardId?.value || "").trim();
  const boxId = String(IX.eventCardBoxId?.value || "").trim();
  const date = normalizeEventCardDate(IX.eventCardDate?.value || "");
  if (date && cardId && boxId) {
    const docId = buildEventInstanceDocId(date, cardId, boxId);
    const match = docId ? IX.events.find((ev) => String(ev.id || "") === docId) : null;
    if (match?.id && match?.boxId) {
      return { eventId: match.id, boxId: match.boxId };
    }
  }

  return { eventId: cardId, boxId };
}

export function buildGlobalLayoutHref() {
  const tournamentId = getTournamentId();
  if (!tournamentId) return "";
  const q = new URLSearchParams();
  q.set("tournamentId", tournamentId);
  const { eventId, boxId } = resolveGlobalLayoutEventContext();
  if (eventId && boxId) {
    q.set("eventId", eventId);
    q.set("boxId", boxId);
  }
  return `./global-layout.html?${q.toString()}`;
}

export function indexTournamentMeta() {
  const t = IX.currentTournament;
  if (t?.id) return { id: t.id, name: t.name, logoText: t.logoText };
  const tid = getTournamentId();
  if (!tid) return null;
  const cachedName = sessionStorage.getItem(`tournamentName:${tid}`);
  if (cachedName) return { id: tid, name: cachedName, logoText: "" };
  return { id: tid };
}
