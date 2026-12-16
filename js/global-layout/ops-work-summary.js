/**
 * 오늘 근무 요약 계산 — 운영일(06:00 시작) 기준 seatHistory + 현재 착석 + 삭제된 Seat 보관 이력
 */
import { GL } from "./state.js";
import { isEmptyPerson, getGlobalSeatSeatedAtMs, toMillis } from "./utils.js";
import { getCurrentTournamentWaiting, getWaitingDisplayStartMs } from "./waiting.js";
import { seatHistoryReasonLabel } from "./seat-history.js";
import { loadArchivedSeatHistorySince } from "../shared/seat-history-archive.js";
import { MIN, seatLabel, personKey } from "./ops-insights-format.js";

const OP_DAY_START_HOUR = 6;

/* 삭제된 Seat 이력(global_seats_archive) — 근무 요약이 열릴 때·1분마다 다시 읽는다 */
let archivedSeats = [];
let archivedFor = "";
export async function refreshArchivedSeats(nowMs = Date.now()) {
  const dayStart = operationalDayStartMs(nowMs);
  try {
    archivedSeats = await loadArchivedSeatHistorySince(GL.tournamentId, dayStart);
    archivedFor = `${GL.tournamentId}|${dayStart}`;
  } catch (err) {
    console.warn("work summary archive:", err?.code || err);
  }
}

/* ---------------- 2) 오늘 근무 요약 ---------------- */

/** 운영일 시작(06:00 KST) ms — 06시 전이면 전날 06시 */
export function operationalDayStartMs(nowMs = Date.now()) {
  const KST = 9 * 60 * MIN; // Asia/Seoul — 서머타임 없음
  const local = new Date(nowMs + KST);
  let start = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), OP_DAY_START_HOUR) - KST;
  if (start > nowMs) start -= 24 * 60 * MIN;
  return start;
}

export function computeWorkSummary(nowMs = Date.now()) {
  const dayStart = operationalDayStartMs(nowMs);
  const seats = Array.isArray(GL.globalSeats) ? GL.globalSeats : [];
  const people = new Map();
  /** 리포트(엑셀) "배치 상세"용 — 사람·Seat·구간 단위 */
  const sessionRows = [];

  const touch = ({ uid, name }) => {
    const key = personKey({ uid, name });
    if (!people.has(key)) {
      people.set(key, {
        key,
        name: String(name || "").trim() || "-",
        totalMs: 0,
        sessions: 0,
        longestMs: 0,
        spans: [],
        lastLeftAt: 0,
        status: "",
        statusMs: 0,
        statusSort: 2
      });
    }
    const p = people.get(key);
    if (name && p.name === "-") p.name = String(name).trim();
    return p;
  };

  const addSession = (p, from, to, detail = {}) => {
    const a = Math.max(Number(from) || 0, dayStart);
    const b = Math.min(Number(to) || 0, nowMs);
    if (!(b > a)) return;
    p.sessions += 1;
    p.spans.push([a, b]);
    sessionRows.push({ name: p.name, seat: detail.seat || "", from: a, to: b, ms: b - a, reason: detail.reason || "" });
  };

  // 같은 기록이 살아 있는 Seat 과 보관소(삭제 후 같은 라벨로 다시 만든 Seat)에 둘 다 있을 수 있어 한 번만 센다
  const seenEntries = new Set();
  const addHistory = (history, seatName) => {
    for (const h of history) {
      if (!h || isEmptyPerson(String(h.person || "").trim())) continue;
      const leftAt = toMillis(h.leftAt);
      if (!leftAt || leftAt < dayStart) continue;
      const seatedAt = toMillis(h.seatedAt) || leftAt;
      const k = `${String(h.personUid || "").trim() || String(h.person).trim()}|${Math.round(seatedAt / 1000)}|${Math.round(leftAt / 1000)}`;
      if (seenEntries.has(k)) continue;
      seenEntries.add(k);
      const p = touch({ uid: h.personUid, name: h.person });
      addSession(p, seatedAt, leftAt, { seat: seatName, reason: seatHistoryReasonLabel(h.reason) });
      p.lastLeftAt = Math.max(p.lastLeftAt, leftAt);
    }
  };
  for (const s of seats) {
    addHistory(Array.isArray(s?.seatHistory) ? s.seatHistory : [], seatLabel(s));
  }
  if (archivedFor === `${GL.tournamentId}|${dayStart}`) {
    for (const a of archivedSeats) addHistory(a.seatHistory, `${a.label || "-"} (삭제)`);
  }
  for (const s of seats) {
    const person = String(s?.person || "").trim();
    if (!isEmptyPerson(person)) {
      const p = touch({ uid: s.personUid, name: person });
      const seatedAt = getGlobalSeatSeatedAtMs(s) || nowMs;
      addSession(p, seatedAt, nowMs, { seat: seatLabel(s), reason: "근무 중" });
      p.status = `${seatLabel(s)} 근무`;
      p.statusMs = nowMs - seatedAt;
      p.statusSort = 0;
    }
  }

  for (const w of getCurrentTournamentWaiting()) {
    const p = touch({ uid: w.uid, name: w.name });
    if (p.statusSort === 0) continue;
    p.status = "대기";
    p.statusMs = nowMs - getWaitingDisplayStartMs(w);
    p.statusSort = 1;
  }

  // 근무 시간은 구간을 합친 뒤 계산 — 배치 10분 안에 다른 Seat 으로 옮기면 새 Seat 착석 시각이
  // 처음 시각을 이어받아 두 구간이 겹친다(같은 시간을 두 번 세지 않게). 1분 안쪽 틈은 연속으로 본다.
  for (const p of people.values()) {
    const spans = p.spans.sort((x, y) => x[0] - y[0]);
    let total = 0;
    let longest = 0;
    let cur = null;
    for (const [a, b] of spans) {
      if (cur && a <= cur[1] + MIN) {
        if (b > cur[1]) {
          total += b - Math.max(a, cur[1]);
          cur[1] = b;
        }
      } else {
        total += b - a;
        cur = [a, b];
      }
      longest = Math.max(longest, cur[1] - cur[0]);
    }
    p.totalMs = total;
    p.longestMs = longest;
    delete p.spans;
  }

  const list = [...people.values()];
  list.sort((a, b) => b.totalMs - a.totalMs || a.name.localeCompare(b.name, "ko"));
  // 평균은 오늘 한 번이라도 근무한 사람 기준 — 막 출근한 0분 인원이 평균을 끌어내려 "많음"이 남발되지 않게
  const worked = list.filter((p) => p.totalMs > 0);
  const avgMs = worked.length ? worked.reduce((acc, p) => acc + p.totalMs, 0) / worked.length : 0;
  sessionRows.sort((x, y) => x.from - y.from || x.name.localeCompare(y.name, "ko"));
  return { list, dayStart, avgMs, sessionRows };
}
