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

/**
 * 좌석을 삭제했다가 같은 카드ID(eventId)+박스+라벨로 다시 만들면 배치 이력을 이어받도록,
 * 삭제 직전 seatHistory 를 별도 컬렉션(global_seats_archive)에 라벨 기준으로 보관한다.
 * seatId 는 재생성 시 바뀔 수 있으므로 라벨을 안정 키로 쓴다.
 */

export function seatHistoryArchiveLabelKey(label = "") {
  const norm = String(label ?? "").trim().replace(/[^A-Za-z0-9_-]/g, "_");
  return norm || "_";
}

export function seatHistoryArchiveDocId(eventId = "", boxId = "", label = "") {
  return `${String(eventId || "").trim()}__${String(boxId || "").trim()}__${seatHistoryArchiveLabelKey(label)}`;
}

const ARCHIVE_MAX = 200;
const RESTORE_MAX = 40; // global-layout/seat-history.js MAX_SEAT_HISTORY 와 같게

/** 운영일 시작 이후 갱신된 보관 이력 — 근무 요약용 [{ label, seatHistory }] */
export async function loadArchivedSeatHistorySince(tournamentId, sinceMs) {
  const tid = String(tournamentId || "").trim();
  if (!tid) return [];
  const snap = await getDocs(query(archiveCollection(tid), where("updatedAt", ">=", Number(sinceMs) || 0)));
  const out = [];
  snap.forEach((d) => {
    const data = d.data() || {};
    const history = Array.isArray(data.seatHistory) ? data.seatHistory.filter((h) => h && typeof h === "object") : [];
    if (history.length) out.push({ label: String(data.label ?? "").trim(), seatHistory: history });
  });
  return out;
}

function archiveCollection(tournamentId) {
  return collection(db, "tournaments", String(tournamentId || "").trim(), "global_seats_archive");
}

/** 삭제되는 좌석의 seatHistory 를 아카이브에 저장(비어 있으면 건너뜀). best-effort. */
export async function archiveSeatHistory(tournamentId, { eventId, boxId, label, seatId, seatHistory } = {}) {
  const tid = String(tournamentId || "").trim();
  const eid = String(eventId || "").trim();
  const bid = String(boxId || "").trim();
  if (!tid || !eid || !bid) return;
  let history = Array.isArray(seatHistory) ? seatHistory.filter((h) => h && typeof h === "object") : [];
  if (!history.length) return;

  const archiveId = seatHistoryArchiveDocId(eid, bid, label);
  try {
    // 예전에 같은 라벨로 보관된 이력은 지우지 않고 합친다(근무 요약이 삭제된 Seat 시간도 세도록)
    try {
      const prev = await getDoc(doc(db, "tournaments", tid, "global_seats_archive", archiveId));
      const old = prev.exists() && Array.isArray(prev.data()?.seatHistory) ? prev.data().seatHistory : [];
      const key = (h) => `${h.personUid || h.person || ""}|${Number(h.seatedAt) || 0}|${Number(h.leftAt) || 0}`;
      const seen = new Set();
      history = [...old, ...history]
        .filter((h) => h && typeof h === "object")
        .filter((h) => (seen.has(key(h)) ? false : (seen.add(key(h)), true)))
        .sort((x, y) => (Number(x.leftAt) || 0) - (Number(y.leftAt) || 0))
        .slice(-ARCHIVE_MAX);
    } catch (_) {
      /* 못 읽으면 이번 이력만 저장 */
    }
    await setDoc(
      doc(db, "tournaments", tid, "global_seats_archive", archiveId),
      {
        eventId: eid,
        boxId: bid,
        label: String(label ?? "").trim(),
        seatId: String(seatId || "").trim(),
        sourceLayoutDocId: `${eid}__${bid}`,
        seatHistory: history,
        updatedAt: Date.now(),
        updatedAtServer: serverTimestamp()
      },
      { merge: true }
    );
  } catch (err) {
    console.warn("archiveSeatHistory:", err?.code || err);
  }
}

/** 단일 좌석(카드+박스+라벨)의 아카이브 이력을 복원. 없으면 []. */
export async function loadArchivedSeatHistory(tournamentId, { eventId, boxId, label } = {}) {
  const tid = String(tournamentId || "").trim();
  const eid = String(eventId || "").trim();
  const bid = String(boxId || "").trim();
  if (!tid || !eid || !bid) return [];
  const archiveId = seatHistoryArchiveDocId(eid, bid, label);
  try {
    const snap = await getDoc(doc(db, "tournaments", tid, "global_seats_archive", archiveId));
    if (!snap.exists()) return [];
    const data = snap.data() || {};
    // 보관소는 최대 200건까지 모아 두지만 Seat 에는 원래대로 최근 40건만 되돌린다(Seat 문서가 커지지 않게)
    const list = Array.isArray(data.seatHistory) ? data.seatHistory.filter((h) => h && typeof h === "object") : [];
    return list.slice(-RESTORE_MAX);
  } catch (err) {
    console.warn("loadArchivedSeatHistory:", err?.code || err);
    return [];
  }
}

/** layout 문서 단위(eventId__boxId)로 라벨키 → seatHistory 맵을 한 번에 로드. */
export async function loadArchivedSeatHistoryByLayoutDoc(tournamentId, eventDocId) {
  const tid = String(tournamentId || "").trim();
  const layoutDocId = String(eventDocId || "").trim();
  const map = new Map();
  if (!tid || !layoutDocId) return map;
  try {
    const snap = await getDocs(
      query(archiveCollection(tid), where("sourceLayoutDocId", "==", layoutDocId))
    );
    snap.forEach((d) => {
      const data = d.data() || {};
      const key = seatHistoryArchiveLabelKey(data.label);
      const history = Array.isArray(data.seatHistory)
        ? data.seatHistory.filter((h) => h && typeof h === "object").slice(-RESTORE_MAX)
        : [];
      if (history.length) map.set(key, history);
    });
  } catch (err) {
    console.warn("loadArchivedSeatHistoryByLayoutDoc:", err?.code || err);
  }
  return map;
}
