/** 대기 명단 수동 추가·삭제, BLOCK 설정(저장 대기열 포함) — fs-waiting-list-undo.js 에서 분리 */
import { db } from "../firebase.js";
import {
  deleteDoc,
  getDocs,
  getDocsFromServer,
  setDoc
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { GL } from "./state.js";
import { makeUid, getAttendanceRef } from "./utils.js";
import { resolveCanonicalWaitingDocId } from "./fs-waiting-merge.js";
import { runFirestoreTransactionWithRetry } from "../shared/firestore-transaction-retry.js";
import {
  applyBlockFieldsToWaitingRow,
  applyWaitingBlockLocal,
  applyWaitingBlockToWaitingArray,
  replaceGlobalWaitingLocal,
  resolveWaitingEntryById,
  setPendingWaitingBlock
} from "./waiting.js";
import {
  dedupeGlobalWaitingRows,
  globalWaitingCollectionRef,
  globalWaitingDocRef,
  personIdentityMatches,
  waitingPersonIdentityKey,
  waitingRowBelongsToTournament
} from "../shared/tournament-waiting-queue.js";
import { diffGlobalWaitingRows, findGlobalWaitingEntryRefs } from "./waiting-entry-refs.js";
import { flushOptimisticGlobalLayoutUi } from "./optimistic-seat-mutation.js";
import { invalidateWaitingPanelFingerprint } from "./panel-ui.js";
import { clearMyWaitingPick } from "./waiting-picks.js";
import { markGlobalLayoutLocalMutation } from "./layout-mutation-guard.js";
import { runSerializedGlobalWaitingWrite, setWaitingBlockSavePending } from "./global-waiting-write-lock.js";

/**
 * 화면(buildTournamentWaitingDisplayList)은 uid·이메일·이름 중 하나만 같아도 같은 사람으로 합치고,
 * 그중 하나라도 BLOCK 이면 BLOCK 으로 보인다. BLOCK 을 풀 때도 같은 기준으로 모든 행을 풀어야
 * 남은 중복 행 때문에 새로고침 후 다시 BLOCK 으로 돌아오지 않는다 (2026-12-12).
 */
function looseSameWaitingPerson(row = {}, target = {}, tournamentId = "") {
  if (!waitingRowBelongsToTournament(row, tournamentId)) return false;
  const uid = String(target?.uid || "").trim();
  const email = String(target?.email || "").trim().toLowerCase();
  const name = String(target?.name || target?.nickname || "").trim();
  const rUid = String(row?.uid || "").trim();
  const rEmail = String(row?.email || "").trim().toLowerCase();
  const rName = String(row?.name || row?.nickname || "").trim();
  return (
    (uid && rUid && uid === rUid) ||
    (email && rEmail && email === rEmail) ||
    (name && rName && name === rName)
  );
}

async function fetchLooseWaitingRefsForUnblock(tournamentId, target) {
  const coll = globalWaitingCollectionRef(db, tournamentId);
  let snap;
  try {
    snap = await getDocsFromServer(coll);
  } catch {
    snap = await getDocs(coll);
  }
  return snap.docs
    .filter((d) => looseSameWaitingPerson({ id: d.id, ...d.data() }, target, tournamentId))
    .map((d) => d.ref);
}

/** BLOCK 연타 시 Firestore 트랜잭션 충돌 방지 — 직렬 저장, 같은 사람은 마지막 상태만 반영 */
const waitingBlockSaveQueue = [];

let waitingBlockSavePumpActive = false;

function waitingBlockSaveKey(target = {}, wid = "") {
  return waitingPersonIdentityKey(target) || `id:${String(wid || "").trim()}`;
}

function enqueueWaitingBlockSave(job = {}) {
  return new Promise((resolve, reject) => {
    waitingBlockSaveQueue.push({ ...job, resolve, reject });
    void pumpWaitingBlockSaveQueue();
  });
}

async function pumpWaitingBlockSaveQueue() {
  if (waitingBlockSavePumpActive) return;
  waitingBlockSavePumpActive = true;
  setWaitingBlockSavePending(true);
  try {
    while (waitingBlockSaveQueue.length) {
      const first = waitingBlockSaveQueue.shift();
      const key = waitingBlockSaveKey(first.target, first.wid);
      const waiters = [{ resolve: first.resolve, reject: first.reject }];
      let latest = first;

      while (waitingBlockSaveQueue.length) {
        const peek = waitingBlockSaveQueue[0];
        if (waitingBlockSaveKey(peek.target, peek.wid) !== key) break;
        const coalesced = waitingBlockSaveQueue.shift();
        latest = coalesced;
        waiters.push({ resolve: coalesced.resolve, reject: coalesced.reject });
      }

      try {
        await setWaitingBlockedOnce(latest.wid, latest.checked, latest.target);
        waiters.forEach((w) => w.resolve());
      } catch (err) {
        waiters.forEach((w) => w.reject(err));
      }
    }
  } finally {
    waitingBlockSavePumpActive = false;
    setWaitingBlockSavePending(waitingBlockSaveQueue.length > 0);
    if (waitingBlockSaveQueue.length) void pumpWaitingBlockSaveQueue();
  }
}

export async function addManualWaitingByName(rawName = "") {
  const name = String(rawName || "").trim();
  if (!name) {
    alert("대기자 이름을 입력하세요.");
    return;
  }
  const input = document.getElementById("manualWaitingNameInput");
  if (input) input.value = name;
  await addManualWaiting();
}

export async function addManualWaiting() {
  const input = document.getElementById("manualWaitingNameInput");
  const name = String(input?.value || "").trim();
  if (!name) {
    alert("대기자 이름을 입력하세요.");
    return;
  }

  const now = Date.now();
  const row = {
    id: makeUid("wait"),
    uid: "",
    email: "",
    name,
    tournamentId: GL.tournamentId,
    joinedAt: now
  };
  const snapshotBefore = JSON.parse(JSON.stringify(GL.globalWaiting || []));
  replaceGlobalWaitingLocal([...(GL.globalWaiting || []), row]);
  flushOptimisticGlobalLayoutUi();
  if (input) input.value = "";

  GL.waitingMutationInFlight = true;
  markGlobalLayoutLocalMutation();
  try {
    const { id, ...rest } = row;
    await runSerializedGlobalWaitingWrite(() =>
      setDoc(globalWaitingDocRef(db, GL.tournamentId, id), rest)
    );
  } catch (err) {
    console.error("addManualWaiting error:", err);
    replaceGlobalWaitingLocal(snapshotBefore);
    flushOptimisticGlobalLayoutUi();
    alert("대기 추가에 실패했습니다.");
  } finally {
    GL.waitingMutationInFlight = false;
  }
}

export async function removeManualWaiting(waitingId = "") {
  const wid = String(waitingId || "").trim();
  if (!wid) return;
  const snapshotBefore = JSON.parse(JSON.stringify(GL.globalWaiting || []));
  const row = snapshotBefore.find((w) => String(w?.id || "").trim() === wid);
  if (!row) return;

  // 같은 사람 앞으로 문서가 여러 개(결정적 id + 예전에 랜덤 id로 남은 잔여분) 쌓여있을
  // 수 있다 — 화면엔 이름 하나로 뭉쳐 보이니 클릭한 행의 id 하나만 지우면 다른 문서가
  // 살아남아 "삭제했는데도 계속 보인다"가 된다. 같은 사람 것으로 매칭되는 문서를 전부 찾아
  // 같이 지운다.
  const person = { uid: row.uid, email: row.email, name: row.name };
  const canonicalRef = globalWaitingDocRef(db, GL.tournamentId, resolveCanonicalWaitingDocId(person));
  const searchedRefs = findGlobalWaitingEntryRefs(db, GL.tournamentId, snapshotBefore, person);
  const allRefs = [globalWaitingDocRef(db, GL.tournamentId, wid), canonicalRef, ...searchedRefs];
  const seenPaths = new Set();
  const refsToDelete = allRefs.filter((r) => {
    if (seenPaths.has(r.path)) return false;
    seenPaths.add(r.path);
    return true;
  });
  const idsToDelete = new Set(refsToDelete.map((r) => r.id));

  const next = snapshotBefore.filter((w) => !idsToDelete.has(String(w?.id || "").trim()));
  GL.waitingMutationInFlight = true;
  markGlobalLayoutLocalMutation();
  replaceGlobalWaitingLocal(next);
  flushOptimisticGlobalLayoutUi();

  const hadSelectedWaiting = idsToDelete.has(GL.selectedWaitingId);
  if (hadSelectedWaiting) {
    GL.selectedWaitingId = "";
  }

  try {
    await runSerializedGlobalWaitingWrite(() =>
      Promise.all(refsToDelete.map((ref) => deleteDoc(ref).catch((err) => {
        // 애초에 존재하지 않던 문서(예: canonicalRef가 아직 안 생겼던 경우)는
        // not-found로 실패해도 무시 — 나머지 문서 삭제는 계속 진행한다.
        if (String(err?.code || "") !== "not-found") throw err;
      })))
    );
    // "내 선택 표시" 서버 해제는 이 삭제 저장이 끝난 뒤에 큐에 넣는다 — 먼저 넣으면
    // 같은 직렬화 큐를 쓰는 삭제 쓰기를 기다리게 되어 매번 지연이 생긴다.
    if (hadSelectedWaiting) void clearMyWaitingPick();
    // 대기자 삭제는 문서 단위로 나뉘면서 "배열 전체 스냅샷" 되돌리기가 더는 성립하지
    // 않아 되돌리기 스택에는 넣지 않는다(좌석 관련 되돌리기는 그대로 동작).
  } catch (err) {
    console.error("removeManualWaiting error:", err);
    replaceGlobalWaitingLocal(snapshotBefore);
    flushOptimisticGlobalLayoutUi();
    alert("대기자 삭제에 실패했습니다.");
  } finally {
    GL.waitingMutationInFlight = false;
  }
}

export async function setWaitingBlocked(waitingId = "", checked = false) {
  const wid = String(waitingId || "").trim();
  if (!wid) return;

  let target = resolveWaitingEntryById(wid);
  if (!target) {
    applyWaitingBlockLocal(wid, checked === true);
    target = resolveWaitingEntryById(wid);
  }
  if (!target) return;

  return enqueueWaitingBlockSave({
    wid,
    checked: checked === true,
    target
  });
}

async function setWaitingBlockedOnce(waitingId = "", checked = false, seedTarget = null) {
  const wid = String(waitingId || "").trim();
  if (!wid) return;

  let target = resolveWaitingEntryById(wid) || seedTarget;
  if (!target) return;

  const now = Date.now();
  const nextChecked = checked === true;
  const snapshotBefore = JSON.parse(JSON.stringify(GL.globalWaiting || []));

  applyWaitingBlockLocal(wid, nextChecked);
  invalidateWaitingPanelFingerprint();
  flushOptimisticGlobalLayoutUi();

  GL.waitingMutationInFlight = true;
  markGlobalLayoutLocalMutation(20_000);
  let blockSaved = false;
  try {
    target = resolveWaitingEntryById(wid) || target;
    const widRef = globalWaitingDocRef(db, GL.tournamentId, wid);
    const matchRefs = findGlobalWaitingEntryRefs(db, GL.tournamentId, GL.globalWaiting, target);
    let refs = matchRefs.some((r) => r.path === widRef.path) ? matchRefs : [widRef, ...matchRefs];
    if (!nextChecked) {
      try {
        const extra = await fetchLooseWaitingRefsForUnblock(GL.tournamentId, target);
        const seen = new Set(refs.map((r) => r.path));
        refs = [...refs, ...extra.filter((r) => !seen.has(r.path))];
      } catch (err) {
        console.warn("fetchLooseWaitingRefsForUnblock:", err?.code || err);
      }
    }

    await runSerializedGlobalWaitingWrite(() =>
      runFirestoreTransactionWithRetry(
        db,
        async (tx) => {
          const targetUid = String(target?.uid || "").trim();
          const [snaps, attSnap] = await Promise.all([
            Promise.all(refs.map((r) => tx.get(r))),
            nextChecked && targetUid ? tx.get(getAttendanceRef(db, GL.tournamentId, targetUid)) : null
          ]);
          const arr = snaps
            .map((s, i) => (s.exists() ? { id: refs[i].id, ...s.data() } : null))
            .filter(Boolean);
          let { next: blockedNext, changed } = applyWaitingBlockToWaitingArray(
            arr,
            wid,
            target,
            nextChecked,
            now
          );
          // 서버에 대기 행이 없어 BLOCK 행을 새로 만들려는데 그 사이 퇴근했거나 Seat 에 배치됐으면 만들지 않는다 —
          // 예전엔 퇴근·배치(대기 행 삭제)와 BLOCK 저장이 엇갈리면 그 사람이 BLOCK 대기로 되살아났다.
          if (nextChecked && blockedNext.length > arr.length && attSnap?.exists?.() &&
            ["checked_out", "assigned"].includes(String(attSnap.data()?.status || "").trim())) {
            return;
          }
          if (!nextChecked) {
            blockedNext = blockedNext.map((row) => {
              if (row?.blockChecked !== true || !looseSameWaitingPerson(row, target, GL.tournamentId)) return row;
              changed = true;
              return applyBlockFieldsToWaitingRow(row, false, now);
            });
          }
          if (!changed) return;
          const next = dedupeGlobalWaitingRows(blockedNext, GL.tournamentId);
          const { toSet, toDelete } = diffGlobalWaitingRows(arr, next);
          for (const { id, data } of toSet) {
            tx.set(globalWaitingDocRef(db, GL.tournamentId, id), data, { merge: true });
          }
          for (const id of toDelete) {
            tx.delete(globalWaitingDocRef(db, GL.tournamentId, id));
          }
        },
        8
      )
    );
    blockSaved = true;
  } catch (err) {
    const code = String(err?.code || "").trim();
    console.error("setWaitingBlocked error:", code || err);
    replaceGlobalWaitingLocal(snapshotBefore);
    const prevRow =
      snapshotBefore.find((w) => String(w?.id || "").trim() === wid) ||
      snapshotBefore.find((w) => personIdentityMatches(w, target));
    if (prevRow) {
      setPendingWaitingBlock(prevRow, prevRow.blockChecked === true, now);
    } else {
      setPendingWaitingBlock(target, false, now);
    }
    flushOptimisticGlobalLayoutUi();
    alert("BLOCK 변경에 실패했습니다.");
    throw err;
  } finally {
    GL.waitingMutationInFlight = false;
    if (blockSaved) {
      applyWaitingBlockLocal(wid, nextChecked);
      invalidateWaitingPanelFingerprint();
      flushOptimisticGlobalLayoutUi();
    }
  }
}
