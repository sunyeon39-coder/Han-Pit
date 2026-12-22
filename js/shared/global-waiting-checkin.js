import { db } from "../firebase.js";
import {
  getDocs,
  query,
  where
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { runFirestoreTransactionWithRetry } from "./firestore-transaction-retry.js";
import { globalWaitingCollectionRef, globalWaitingDocRef } from "./tournament-waiting-queue.js";
import { diffGlobalWaitingRows } from "../global-layout/waiting-entry-refs.js";
import { runSerializedGlobalWaitingWrite } from "../global-layout/global-waiting-write-lock.js";

function waitingRowMatchesCheckIn(item = {}, uid = "", tournamentId = "") {
  if (!item || typeof item !== "object") return false;
  const itemUid = String(item.uid || "").trim();
  const itemTournamentId = String(item.tournamentId || "").trim();
  const tid = String(tournamentId || "").trim();
  if (itemUid !== String(uid || "").trim()) return false;
  if (!itemTournamentId) return true;
  return itemTournamentId === tid;
}

export function buildCheckInWaitingRow({
  uid = "",
  email = "",
  nickname = "",
  tournamentId = "",
  nowMs = Date.now(),
  existing = null
} = {}) {
  const safeUid = String(uid || "").trim();
  const now = Number(nowMs) || Date.now();
  const base = existing && typeof existing === "object" ? { ...existing } : {};
  const row = {
    ...base,
    id: String(base.id || `w_${safeUid}`).trim() || `w_${safeUid}`,
    uid: safeUid,
    email: String(email || "").trim(),
    name: String(nickname || "").trim() || safeUid,
    addedAt: now,
    joinedAt: now,
    createdAt: now,
    source: "checkin",
    tournamentId: String(tournamentId || "").trim(),
    // 출근하면 "근무 전"으로 — 관리자가 "근무 시작"을 눌러야 대기에 들어간다 (global-layout/pre-shift.js)
    // 본인이 출근하기를 누를 때마다 항상 근무 전 — 출근 상태 저장과 이 행 저장 사이에 관리자 화면의
    // 자동 복구(realtime.js healMissingWaitingFromAttendance)가 일반 대기 행을 먼저 만들 수 있어서,
    // 기존 행이 있어도 덮어쓴다. (출근 복구는 대기 행이 없을 때만 이 경로를 탄다)
    preShift: true,
    preShiftAt: now
  };
  if (existing?.blockChecked !== true) {
    row.blockChecked = false;
    row.blockCheckedAt = null;
    row.blockAccumulatedMs = Number(existing?.blockAccumulatedMs || 0) || 0;
  }
  delete row.joinedAtServer;
  delete row.carryStartedAt;
  return row;
}

/** 이 사람의 기존 대기 줄 조회 — 출근 버튼을 누르자마자 미리 시작해 upsert 에 넘길 수 있다 */
export function queryExistingCheckInWaitingRows(tournamentId = "", uid = "") {
  const tid = String(tournamentId || "").trim();
  const safeUid = String(uid || "").trim();
  if (!tid || !safeUid) return Promise.resolve(null);
  return getDocs(query(globalWaitingCollectionRef(db, tid), where("uid", "==", safeUid)));
}

/**
 * Firestore global_waiting 에 출근 대기 행을 트랜잭션으로 추가·갱신
 * existingRowsPromise: queryExistingCheckInWaitingRows 를 미리 돌려 둔 것(없으면 여기서 조회)
 */
export async function upsertCheckInIntoGlobalWaiting({
  uid = "",
  email = "",
  nickname = "",
  tournamentId = "",
  existingRowsPromise = null
} = {}) {
  const safeUid = String(uid || "").trim();
  const tid = String(tournamentId || "").trim();
  if (!safeUid || !tid) return { ok: false, row: null };

  const now = Date.now();
  let savedRow = null;

  const existingSnap =
    (existingRowsPromise && (await existingRowsPromise.catch(() => null))) ||
    (await queryExistingCheckInWaitingRows(tid, safeUid));
  const candidateRefs = existingSnap.docs.map((d) => d.ref);
  const canonicalRef = globalWaitingDocRef(db, tid, `w_${safeUid}`);
  if (!candidateRefs.some((r) => r.path === canonicalRef.path)) candidateRefs.push(canonicalRef);

  await runSerializedGlobalWaitingWrite(() => runFirestoreTransactionWithRetry(db, async (tx) => {
    const snaps = await Promise.all(candidateRefs.map((r) => tx.get(r)));
    const prevRows = snaps
      .map((s, i) => (s.exists() ? { id: candidateRefs[i].id, ...s.data() } : null))
      .filter(Boolean);

    const existing = prevRows.find((row) => waitingRowMatchesCheckIn(row, safeUid, tid)) || null;
    savedRow = buildCheckInWaitingRow({
      uid: safeUid,
      email,
      nickname,
      tournamentId: tid,
      nowMs: now,
      existing
    });

    const { toSet, toDelete } = diffGlobalWaitingRows(prevRows, [savedRow]);
    for (const { id, data } of toSet) {
      tx.set(globalWaitingDocRef(db, tid, id), data, { merge: true });
    }
    for (const id of toDelete) {
      tx.delete(globalWaitingDocRef(db, tid, id));
    }
  }));

  return { ok: true, row: savedRow };
}

/** index·통합배치도 로컬 캐시에 출근 행을 즉시 반영 */
export function mergeCheckInRowIntoLocalWaiting(list = [], row = null, tournamentId = "") {
  if (!row || typeof row !== "object") return Array.isArray(list) ? [...list] : [];
  const tid = String(tournamentId || row.tournamentId || "").trim();
  const uid = String(row.uid || "").trim();
  const next = Array.isArray(list) ? [...list] : [];
  const idx = next.findIndex((item) => waitingRowMatchesCheckIn(item, uid, tid));
  if (idx >= 0) next[idx] = { ...next[idx], ...row };
  else next.push({ ...row });
  return next;
}
