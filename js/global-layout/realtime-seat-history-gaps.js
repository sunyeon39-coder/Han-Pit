/** 좌석 스냅샷 사이에 빠진 앉음/일어남 기록 찾아 채우기 — realtime.js 에서 분리 */
import { db } from "../firebase.js";
import { doc, runTransaction } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { GL } from "./state.js";
import { getGlobalSeatSeatedAtMs, isEmptyPerson } from "./utils.js";
import { appendSeatHistoryPatch, buildSeatHistoryEntry } from "./seat-history.js";

function seatPersonIsSame(prev, next) {
  const pUid = String(prev?.personUid || "").trim();
  const nUid = String(next?.personUid || "").trim();
  if (pUid && nUid) return pUid === nUid;
  const pEmail = String(prev?.personEmail || "").trim().toLowerCase();
  const nEmail = String(next?.personEmail || "").trim().toLowerCase();
  if (pEmail && nEmail) return pEmail === nEmail;
  const pName = String(prev?.person || "").trim();
  const nName = String(next?.person || "").trim();
  return !!pName && pName === nName;
}

function seatHistoryEntryMatches(a, b) {
  const aUid = String(a?.personUid || "").trim();
  const bUid = String(b?.personUid || "").trim();
  const aName = String(a?.person || "").trim();
  const bName = String(b?.person || "").trim();
  const samePerson = aUid && bUid ? aUid === bUid : !!aName && aName === bName;
  if (!samePerson) return false;
  const aSeated = Number(a?.seatedAt) || 0;
  const bSeated = Number(b?.seatedAt) || 0;
  // 같은 사람의 같은 착석 구간이면(±3s) 동일 항목으로 간주 → 중복 기록 방지
  return Math.abs(aSeated - bSeated) < 3000;
}

/**
 * 좌석 점유자가 바뀌었는데(비우기·교체·이동 등) 어떤 쓰기 경로가 seatHistory 를
 * 남기지 못한 경우를 스냅샷 비교로 감지해 누락분만 채운다. 이미 기록된 항목은 건너뛴다.
 */
export function detectSeatHistoryGaps(prevSeats, nextBySeatId, now) {
  const gaps = [];
  for (const prev of prevSeats || []) {
    const sid = String(prev?.seatId || "").trim();
    if (!sid) continue;
    const next = nextBySeatId.get(sid);
    if (!next) continue;
    const prevName = String(prev.person || "").trim();
    if (isEmptyPerson(prevName)) continue;
    if (seatPersonIsSame(prev, next)) continue;

    const nextName = String(next.person || "").trim();
    const reason = isEmptyPerson(nextName) ? "clear" : "replace";
    const entry = buildSeatHistoryEntry({
      person: prevName,
      personUid: prev.personUid,
      personEmail: prev.personEmail,
      seatedAt: getGlobalSeatSeatedAtMs(prev) || Number(prev.seatedAt) || 0,
      leftAt: now,
      reason
    });
    if (!entry) continue;

    const existing = Array.isArray(next.seatHistory) ? next.seatHistory : [];
    if (existing.some((h) => seatHistoryEntryMatches(h, entry))) continue;

    const docId = String(next.__firestoreDocId || "").trim();
    if (!docId) continue;
    gaps.push({ docId, entry });
  }
  return gaps;
}

export async function persistSeatHistoryGaps(gaps) {
  if (!gaps?.length || !GL.tournamentId) return;
  for (const gap of gaps) {
    const ref = doc(db, "tournaments", GL.tournamentId, "global_seats", gap.docId);
    try {
      await runTransaction(db, async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists()) return;
        const data = snap.data() || {};
        const existing = Array.isArray(data.seatHistory) ? data.seatHistory : [];
        if (existing.some((h) => seatHistoryEntryMatches(h, gap.entry))) return;
        const next = appendSeatHistoryPatch(existing, gap.entry);
        if (!next) return;
        tx.set(ref, { seatHistory: next }, { merge: true });
      });
    } catch (err) {
      console.warn("persistSeatHistoryGaps:", err?.code || err);
    }
  }
}
