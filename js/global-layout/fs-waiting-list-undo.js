import { db } from "../firebase.js";
import {
  deleteDoc,
  doc,
  getDocs,
  getDocsFromServer,
  setDoc,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import {
  buildSeatAssignedNotificationWrite,
  buildSeatAssignedTargetUrl,
  buildSeatClearedNotificationWrite
} from "../shared/seat-notification-push.js";
import { GL } from "./state.js";
import { getAttendanceRef, isEmptyPerson, makeUid, resolveGlobalSeatDocRefForUndo } from "./utils.js";
import { getCandidateSeatRefsForPerson } from "./seat-candidates.js";
import { rebuildWaitingAfterSeatToWait, resolveCanonicalWaitingDocId } from "./fs-waiting-merge.js";
import { runFirestoreTransactionWithRetry } from "../shared/firestore-transaction-retry.js";
import {
  applyWaitingBlockLocal,
  applyWaitingBlockToWaitingArray,
  applyBlockFieldsToWaitingRow,
  replaceGlobalWaitingLocal,
  resolveWaitingEntryById,
  setPendingWaitingBlock
} from "./waiting.js";
import {
  dedupeGlobalWaitingRows,
  personIdentityMatches,
  waitingPersonIdentityKey,
  globalWaitingDocRef,
  globalWaitingCollectionRef,
  waitingRowBelongsToTournament
} from "../shared/tournament-waiting-queue.js";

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
import { findGlobalWaitingEntryRefs, diffGlobalWaitingRows } from "./waiting-entry-refs.js";
import { flushOptimisticGlobalLayoutUi } from "./optimistic-seat-mutation.js";
import { invalidateWaitingPanelFingerprint } from "./panel-ui.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import { clearMyWaitingPick } from "./waiting-picks.js";
import { updateGlobalMetaToolbar } from "./toolbar.js";
import { syncLayoutProjection } from "./fs-layout-projection.js";
import {
  popGlobalUndo,
  popGlobalRedo,
  pushGlobalRedo,
  pushGlobalUndo,
  restoreGlobalRedo,
  restoreGlobalUndo
} from "./undo-stack.js";
import { markGlobalLayoutLocalMutation, markSkipSeatRecovery } from "./layout-mutation-guard.js";
import { runSerializedGlobalWaitingWrite, setWaitingBlockSavePending } from "./global-waiting-write-lock.js";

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

function resolveUndoSeatRef(payload = {}) {
  const ref = resolveGlobalSeatDocRefForUndo(payload, GL.tournamentId);
  if (!ref) throw new Error("seat_not_found");
  return ref;
}

function removeSeatFromGlobalLayoutLocal(payload = {}) {
  const seatId = String(payload.targetSeatId || payload.seatId || "").trim();
  const docId = String(payload.firestoreDocId || "").trim();
  if (!seatId && !docId) return;

  GL.globalSeats = GL.globalSeats.filter((seat) => {
    const sid = String(seat?.seatId || "").trim();
    const cachedId = String(seat?.__firestoreDocId || "").trim();
    if (docId && cachedId === docId) return false;
    if (seatId && sid === seatId && (!docId || cachedId === docId || !cachedId)) return false;
    return true;
  });

  if (seatId) GL.selectedSeatIds.delete(seatId);
  if (docId) GL.selectedSeatIds.delete(docId);
}

function resetGlobalLayoutSelectionAfterUndo(snap = null) {
  if (!snap || typeof snap !== "object") return;
  if (snap.kind === "assign" || snap.kind === "clear_seat" || snap.kind === "add_seat") {
    GL.selectedWaitingId = "";
    void clearMyWaitingPick();
  }
}

function appendSeatShellFields(fields = {}, payload = {}) {
  const shell =
    payload.seatSnapshot && typeof payload.seatSnapshot === "object" ? payload.seatSnapshot : null;
  if (!shell) return fields;

  const out = { ...fields };
  const label = String(shell.label ?? shell.no ?? "").trim();
  if (label) {
    out.label = label;
    out.no = Number(shell.no ?? shell.order ?? label) || out.no;
  }
  if (shell.order != null && Number.isFinite(Number(shell.order))) {
    out.order = Number(shell.order);
  }
  if (shell.x != null && Number.isFinite(Number(shell.x))) out.x = Number(shell.x);
  if (shell.y != null && Number.isFinite(Number(shell.y))) out.y = Number(shell.y);
  const seatId = String(shell.seatId || payload.seatId || payload.targetSeatId || "").trim();
  if (seatId) out.seatId = seatId;
  return out;
}

function resolveAssignedSeatedAt(payload = {}, fallbackMs = Date.now()) {
  const ms = Number(payload.assignedSeatedAt || payload.assignSeatedAt || 0);
  return Number.isFinite(ms) && ms > 0 ? ms : fallbackMs;
}

function resolveWaitingJoinedAt(payload = {}, waitingRow = {}, fallbackMs = Date.now()) {
  const waitingBefore = Array.isArray(payload.waitingBefore) ? payload.waitingBefore : [];
  const wid = String(waitingRow.id || "").trim();
  const wUid = String(waitingRow.uid || "").trim();
  const wEmail = String(waitingRow.email || "").trim();
  const wName = String(waitingRow.name || "").trim();

  const fromBefore = waitingBefore.find((w) => {
    if (!w || typeof w !== "object") return false;
    const rowId = String(w.id || "").trim();
    const rowUid = String(w.uid || "").trim();
    const rowEmail = String(w.email || "").trim();
    const rowName = String(w.name || "").trim();
    if (wid && rowId === wid) return true;
    if (wUid && rowUid && rowUid === wUid) return true;
    if (wEmail && rowEmail && rowEmail === wEmail) return true;
    if (!wUid && !wEmail && wName && rowName === wName) return true;
    return false;
  });

  if (fromBefore) {
    const preserved = Number(
      fromBefore.joinedAt || fromBefore.addedAt || fromBefore.createdAt || 0
    );
    if (Number.isFinite(preserved) && preserved > 0) return preserved;
  }

  const direct = Number(waitingRow.joinedAt || waitingRow.addedAt || waitingRow.createdAt || 0);
  return Number.isFinite(direct) && direct > 0 ? direct : fallbackMs;
}

function resolveReturnedJoinedAt(payload = {}, fallbackMs = Date.now()) {
  const ms = Number(payload.returnedJoinedAt || 0);
  if (Number.isFinite(ms) && ms > 0) return ms;
  return fallbackMs;
}

function beginUndoRedoMutation() {
  markGlobalLayoutLocalMutation();
  markSkipSeatRecovery();
  GL.waitingMutationInFlight = true;
}

function endUndoRedoMutation() {
  GL.waitingMutationInFlight = false;
}

function applySeatSnapshotToGlobalSeats(snapshot = {}, firestoreDocId = "") {
  const seatId = String(snapshot.seatId || "").trim();
  if (!seatId) return;

  const docId = String(firestoreDocId || snapshot.__firestoreDocId || "").trim();
  const label = String(snapshot.label ?? snapshot.no ?? seatId).trim();
  const order = Number(snapshot.order ?? snapshot.no ?? 0) || 0;
  const row = {
    ...snapshot,
    seatId,
    label,
    no: Number(snapshot.no ?? order) || order,
    order,
    __firestoreDocId: docId || snapshot.__firestoreDocId || ""
  };

  const idx = GL.globalSeats.findIndex((s) => String(s.seatId || "").trim() === seatId);
  if (idx >= 0) GL.globalSeats[idx] = { ...GL.globalSeats[idx], ...row };
  else GL.globalSeats.push(row);
}

function syncGlobalSeatFromAssignPayload(payload = {}, mode = "undo") {
  const sid = String(payload.targetSeatId || "").trim();
  if (!sid) return;

  const idx = GL.globalSeats.findIndex((s) => String(s.seatId || "").trim() === sid);
  if (idx < 0) return;

  const row = { ...GL.globalSeats[idx] };
  if (payload.seatSnapshot && typeof payload.seatSnapshot === "object") {
    Object.assign(row, payload.seatSnapshot);
  }

  if (mode === "undo") {
    const before = payload.seatBefore && typeof payload.seatBefore === "object" ? payload.seatBefore : null;
    if (before && !isEmptyPerson(String(before.person || "").trim())) {
      row.person = String(before.person || "").trim();
      row.personUid = String(before.personUid || "").trim();
      row.personEmail = String(before.personEmail || "").trim();
      row.seatedAt = before.seatedAt ? Number(before.seatedAt) : null;
      row.status = String(before.status || "").trim() || "occupied";
    } else {
      row.person = "비어있음";
      row.personUid = "";
      row.personEmail = "";
      row.seatedAt = null;
      row.status = "empty";
    }
  } else {
    const waiting = payload.waiting && typeof payload.waiting === "object" ? payload.waiting : {};
    row.person = String(waiting.name || "").trim();
    row.personUid = String(waiting.uid || "").trim();
    row.personEmail = String(waiting.email || "").trim();
    row.seatedAt = resolveAssignedSeatedAt(payload);
    row.status = "occupied";
  }

  GL.globalSeats[idx] = row;
}

function syncGlobalSeatFromClearPayload(payload = {}, mode = "undo") {
  const sid = String(payload.targetSeatId || "").trim();
  if (!sid) return;

  const idx = GL.globalSeats.findIndex((s) => String(s.seatId || "").trim() === sid);
  if (idx < 0) return;

  const row = { ...GL.globalSeats[idx] };
  if (payload.seatSnapshot && typeof payload.seatSnapshot === "object") {
    Object.assign(row, payload.seatSnapshot);
  }

  const before = payload.seatBefore && typeof payload.seatBefore === "object" ? payload.seatBefore : null;
  if (mode === "undo") {
    if (!before) return;
    row.person = String(before.person || "").trim() || "비어있음";
    row.personUid = String(before.personUid || "").trim();
    row.personEmail = String(before.personEmail || "").trim();
    row.seatedAt = before.seatedAt ? Number(before.seatedAt) : null;
    row.status = String(before.status || "").trim() || "occupied";
  } else {
    row.person = "비어있음";
    row.personUid = "";
    row.personEmail = "";
    row.seatedAt = null;
    row.status = "empty";
  }

  GL.globalSeats[idx] = row;
}

function syncGlobalWaitingFromPayload(payload = {}, mode = "undo") {
  if (mode === "undo" && Array.isArray(payload.waitingBefore)) {
    replaceGlobalWaitingLocal(JSON.parse(JSON.stringify(payload.waitingBefore)));
    return;
  }
  if (mode !== "redo") return;

  if (payload.kind === "clear_seat") {
    const seatBefore = payload.seatBefore && typeof payload.seatBefore === "object" ? payload.seatBefore : null;
    const prevName = String(seatBefore?.person || "").trim();
    if (!seatBefore || isEmptyPerson(prevName)) return;

    const base = Array.isArray(payload.waitingBefore)
      ? JSON.parse(JSON.stringify(payload.waitingBefore))
      : [...(GL.globalWaiting || [])];
    const bumpJoinedAt = resolveReturnedJoinedAt(payload, Date.now());
    const nextWaiting = rebuildWaitingAfterSeatToWait(
      base,
      GL.tournamentId,
      {
        uid: String(seatBefore.personUid || "").trim(),
        email: String(seatBefore.personEmail || "").trim(),
        name: prevName
      },
      bumpJoinedAt,
      { source: "seat_clear", resetJoinedAt: true }
    );
    replaceGlobalWaitingLocal(nextWaiting);
    return;
  }

  if (payload.kind !== "assign" || !Array.isArray(payload.waitingBefore)) return;

  const waitingRow = payload.waiting && typeof payload.waiting === "object" ? payload.waiting : null;
  if (!waitingRow) return;

  const waitingTournamentId = String(waitingRow.tournamentId || GL.tournamentId).trim();
  const waitingId = String(waitingRow.id || "").trim();
  const waitingUid = String(waitingRow.uid || "").trim();
  const waitingEmail = String(waitingRow.email || "").trim();
  const waitingName = String(waitingRow.name || "").trim();

  let nextWaiting = payload.waitingBefore.filter((w) => {
    if (!w || typeof w !== "object") return false;
    const wId = String(w.id || "").trim();
    const wUid = String(w.uid || "").trim();
    const wEmail = String(w.email || "").trim();
    const wName = String(w.name || "").trim();
    const wTid = String(w.tournamentId || "").trim();
    const sameTournament = !wTid || wTid === waitingTournamentId;
    if (!sameTournament) return true;
    if (waitingId && wId === waitingId) return false;
    if (waitingUid && wUid && wUid === waitingUid) return false;
    if (waitingEmail && wEmail && wEmail === waitingEmail) return false;
    if (!waitingUid && !waitingEmail && waitingName && wName === waitingName) return false;
    return true;
  });

  const seatBefore = payload.seatBefore && typeof payload.seatBefore === "object" ? payload.seatBefore : null;
  const prevUid = String(seatBefore?.personUid || "").trim();
  const prevEmail = String(seatBefore?.personEmail || "").trim();
  const prevName = String(seatBefore?.person || "").trim();
  if (seatBefore && !isEmptyPerson(prevName)) {
    const bumpJoinedAt = Number(payload.swapReturnedJoinedAt || 0) || Date.now();
    nextWaiting = rebuildWaitingAfterSeatToWait(
      nextWaiting,
      GL.tournamentId,
      { uid: prevUid, email: prevEmail, name: prevName },
      bumpJoinedAt,
      { source: "seat_swap", resetJoinedAt: true }
    );
  }

  replaceGlobalWaitingLocal(nextWaiting);
}

// 근무자 화면의 "내 배치됨" 배지는 layout_notifications/{uid}만 본다 — 되돌리기/다시하기로
// 좌석 점유자가 바뀌었는데 이 문서를 안 바꾸면, 좌석에서 빠진 사람 화면에 배치가 계속 남거나
// 다시 앉은 사람 화면엔 배치가 안 뜬다. 복원된 배치는 acknowledged:true로 써서 배지만
// 갱신하고 알림(모달·푸시)은 다시 울리지 않는다.
function seatNotificationRef(uid) {
  return doc(db, "layout_notifications", String(uid || "").trim());
}

function seatLabelForUndo(seatId = "", fallback = "") {
  const sid = String(seatId || "").trim();
  const seat = (GL.globalSeats || []).find((s) => String(s?.seatId || "").trim() === sid);
  return String(seat?.label || seat?.no || fallback || "").trim();
}

function seatRestoredNotificationWrite(uid, { eventId = "", boxId = "", seatId = "", seatLabel = "" } = {}, now = Date.now()) {
  return {
    ...buildSeatAssignedNotificationWrite(uid, {
      tournamentId: GL.tournamentId,
      eventId: String(eventId || "").trim(),
      boxId: String(boxId || "").trim(),
      seatId: String(seatId || "").trim(),
      seatLabel: String(seatLabel || "").trim(),
      targetUrl: buildSeatAssignedTargetUrl(GL.tournamentId, eventId, boxId),
      createdAt: now,
      notifyAt: now,
      updatedAt: now,
      updatedAtServer: serverTimestamp()
    }),
    acknowledged: true,
    acknowledgedAt: now
  };
}

function setSeatClearedNotification(tx, uid, now = Date.now()) {
  const u = String(uid || "").trim();
  if (!u) return;
  tx.set(
    seatNotificationRef(u),
    buildSeatClearedNotificationWrite({ createdAt: now, updatedAtServer: serverTimestamp() }),
    { merge: true }
  );
}

function setSeatRestoredNotification(tx, uid, seatInfo = {}, now = Date.now()) {
  const u = String(uid || "").trim();
  if (!u) return;
  tx.set(seatNotificationRef(u), seatRestoredNotificationWrite(u, seatInfo, now), { merge: true });
}

async function undoAssignPayload(payload) {
  const seatRef = resolveUndoSeatRef(payload);
  const now = Date.now();
  const waitingRow = payload.waiting && typeof payload.waiting === "object" ? payload.waiting : null;
  if (!waitingRow) throw new Error("undo_assign_missing_waiting");
  const waitingId = String(waitingRow.id || "").trim();
  const waitingBefore = Array.isArray(payload.waitingBefore) ? payload.waitingBefore : null;
  const restoredWaitingRow =
    (waitingId && waitingBefore?.find((w) => String(w?.id || "").trim() === waitingId)) || waitingRow;
  const seatBefore = payload.seatBefore && typeof payload.seatBefore === "object" ? payload.seatBefore : null;

  await runSerializedGlobalWaitingWrite(() => runFirestoreTransactionWithRetry(db, async (tx) => {
    tx.set(
      seatRef,
      appendSeatShellFields(
        seatBefore
          ? {
              person: String(seatBefore.person || "").trim() || "비어있음",
              personUid: String(seatBefore.personUid || "").trim(),
              personEmail: String(seatBefore.personEmail || "").trim(),
              seatedAt: seatBefore.seatedAt ? Number(seatBefore.seatedAt) : null,
              status: String(seatBefore.status || "").trim() || "occupied",
              updatedAt: now,
              updatedAtServer: serverTimestamp()
            }
          : {
              person: "비어있음",
              personUid: "",
              personEmail: "",
              seatedAt: null,
              status: "empty",
              updatedAt: now,
              updatedAtServer: serverTimestamp()
            },
        payload
      ),
      { merge: true }
    );

    if (waitingId) {
      const { id: _drop, ...rest } = restoredWaitingRow;
      tx.set(globalWaitingDocRef(db, GL.tournamentId, waitingId), rest, { merge: true });
    }

    const uid = String(waitingRow.uid || "").trim();
    if (uid) {
      tx.set(
        getAttendanceRef(db, GL.tournamentId, uid),
        {
          uid,
          email: String(waitingRow.email || "").trim(),
          name: String(waitingRow.name || "").trim(),
          tournamentId: GL.tournamentId,
          status: "waiting",
          statusChangedAt: resolveWaitingJoinedAt(payload, waitingRow, now),
          updatedAt: now,
          updatedAtServer: serverTimestamp()
        },
        { merge: true }
      );
    }

    const seatUid = String(seatBefore?.personUid || "").trim();
    if (uid && uid !== seatUid) setSeatClearedNotification(tx, uid, now);
    if (seatUid) {
      setSeatRestoredNotification(
        tx,
        seatUid,
        {
          eventId: payload.eventId,
          boxId: payload.boxId,
          seatId: payload.targetSeatId,
          seatLabel: seatLabelForUndo(payload.targetSeatId)
        },
        now
      );
      tx.set(
        getAttendanceRef(db, GL.tournamentId, seatUid),
        {
          uid: seatUid,
          email: String(seatBefore?.personEmail || "").trim(),
          name: String(seatBefore?.person || "").trim(),
          tournamentId: GL.tournamentId,
          status: "assigned",
          statusChangedAt: Number(seatBefore?.seatedAt || 0) || now,
          updatedAt: now,
          updatedAtServer: serverTimestamp()
        },
        { merge: true }
      );
    }
  }));

  await syncLayoutProjection(payload.eventId, payload.boxId);
}

async function undoClearSeatPayload(payload) {
  const seatRef = resolveUndoSeatRef(payload);
  const seatBefore = payload.seatBefore && typeof payload.seatBefore === "object" ? payload.seatBefore : null;
  if (!seatBefore) throw new Error("undo_clear_missing_seat");
  const now = Date.now();
  // 좌석을 비운 결과 대기로 돌아갔던 사람을 되돌리는 것 — 그 사람의 대기 문서(들)를 찾아
  // 좌석 복원과 같은 트랜잭션에서 지운다.
  const restoredPerson = {
    uid: String(seatBefore.personUid || "").trim(),
    email: String(seatBefore.personEmail || "").trim(),
    name: String(seatBefore.person || "").trim()
  };
  const waitingRefsToRemove = findGlobalWaitingEntryRefs(db, GL.tournamentId, GL.globalWaiting, restoredPerson);

  await runSerializedGlobalWaitingWrite(() => runFirestoreTransactionWithRetry(db, async (tx) => {
    const waitingSnaps = await Promise.all(waitingRefsToRemove.map((r) => tx.get(r)));

    tx.set(
      seatRef,
      appendSeatShellFields(
        {
          person: String(seatBefore.person || "").trim() || "비어있음",
          personUid: String(seatBefore.personUid || "").trim(),
          personEmail: String(seatBefore.personEmail || "").trim(),
          seatedAt: seatBefore.seatedAt ? Number(seatBefore.seatedAt) : null,
          status: String(seatBefore.status || "").trim() || "occupied",
          updatedAt: now,
          updatedAtServer: serverTimestamp()
        },
        payload
      ),
      { merge: true }
    );

    waitingSnaps.forEach((snap, i) => {
      if (snap.exists()) tx.delete(waitingRefsToRemove[i]);
    });

    const uid = String(seatBefore.personUid || "").trim();
    if (uid) {
      setSeatRestoredNotification(
        tx,
        uid,
        {
          eventId: payload.eventId,
          boxId: payload.boxId,
          seatId: payload.targetSeatId,
          seatLabel: seatLabelForUndo(payload.targetSeatId)
        },
        now
      );
      tx.set(
        getAttendanceRef(db, GL.tournamentId, uid),
        {
          uid,
          email: String(seatBefore.personEmail || "").trim(),
          name: String(seatBefore.person || "").trim(),
          tournamentId: GL.tournamentId,
          status: "assigned",
          statusChangedAt: Number(seatBefore.seatedAt || 0) || now,
          updatedAt: now,
          updatedAtServer: serverTimestamp()
        },
        { merge: true }
      );
    }
  }));

  await syncLayoutProjection(payload.eventId, payload.boxId);
}

async function redoAssignPayload(payload) {
  const waitingRow = payload.waiting && typeof payload.waiting === "object" ? payload.waiting : null;
  if (!waitingRow) throw new Error("redo_assign_missing_waiting");

  const targetSeatId = String(payload.targetSeatId || "").trim();
  const eventId = String(payload.eventId || "").trim();
  const boxId = String(payload.boxId || "").trim();
  if (!targetSeatId || !eventId || !boxId) throw new Error("redo_assign_bad_ref");

  const seatBefore = payload.seatBefore && typeof payload.seatBefore === "object" ? payload.seatBefore : null;
  const seatRef = resolveUndoSeatRef({
    targetSeatId,
    eventId,
    boxId,
    firestoreDocId: payload.firestoreDocId
  });
  const now = Date.now();
  const seatedAt = resolveAssignedSeatedAt(payload, now);
  const waitingId = String(waitingRow.id || "").trim();
  const waitingUid = String(waitingRow.uid || "").trim();

  const prevUid = String(seatBefore?.personUid || "").trim();
  const prevEmail = String(seatBefore?.personEmail || "").trim();
  const prevName = String(seatBefore?.person || "").trim();
  const bumpJoinedAt = Number(payload.swapReturnedJoinedAt || 0) || now;
  // 밀려나는 기존 점유자가 예전에 남긴 대기 문서(들) — BLOCK 상태를 잃지 않으려면
  // 새로 만들기 전에 반드시 먼저 찾아봐야 한다.
  const prevWaitingRefs =
    seatBefore && !isEmptyPerson(prevName)
      ? findGlobalWaitingEntryRefs(db, GL.tournamentId, GL.globalWaiting, {
          uid: prevUid,
          email: prevEmail,
          name: prevName
        })
      : [];

  await runSerializedGlobalWaitingWrite(() => runFirestoreTransactionWithRetry(db, async (tx) => {
    const seatSnap = await tx.get(seatRef);
    if (!seatSnap?.exists()) throw new Error("seat_not_found");

    const prevWaitingSnaps = await Promise.all(prevWaitingRefs.map((r) => tx.get(r)));
    const prevExistingRows = prevWaitingSnaps
      .map((s, i) => (s.exists() ? { id: prevWaitingRefs[i].id, ...s.data() } : null))
      .filter(Boolean);
    const prevWaitingRow =
      seatBefore && !isEmptyPerson(prevName)
        ? rebuildWaitingAfterSeatToWait(
            prevExistingRows,
            GL.tournamentId,
            { uid: prevUid, email: prevEmail, name: prevName },
            bumpJoinedAt,
            {
              source: "seat_swap",
              resetJoinedAt: true,
              ...(prevExistingRows[0]?.id || prevUid
                ? { id: prevExistingRows[0]?.id || `w_${prevUid}` }
                : {})
            }
          )[0]
        : null;

    tx.set(
      seatRef,
      appendSeatShellFields(
        {
          person: String(waitingRow.name || "").trim(),
          personUid: String(waitingRow.uid || "").trim(),
          personEmail: String(waitingRow.email || "").trim(),
          seatedAt,
          status: "occupied",
          updatedAt: now,
          updatedAtServer: serverTimestamp()
        },
        payload
      ),
      { merge: true }
    );

    if (waitingId) tx.delete(globalWaitingDocRef(db, GL.tournamentId, waitingId));
    if (seatBefore && !isEmptyPerson(prevName)) {
      const { toSet: prevToSet, toDelete: prevToDelete } = diffGlobalWaitingRows(
        prevExistingRows,
        prevWaitingRow ? [prevWaitingRow] : []
      );
      for (const { id, data } of prevToSet) {
        tx.set(globalWaitingDocRef(db, GL.tournamentId, id), data, { merge: true });
      }
      for (const id of prevToDelete) {
        tx.delete(globalWaitingDocRef(db, GL.tournamentId, id));
      }
    }

    if (waitingUid) {
      setSeatRestoredNotification(
        tx,
        waitingUid,
        { eventId, boxId, seatId: targetSeatId, seatLabel: seatLabelForUndo(targetSeatId) },
        now
      );
      tx.set(
        getAttendanceRef(db, GL.tournamentId, waitingUid),
        {
          uid: waitingUid,
          email: String(waitingRow.email || "").trim(),
          name: String(waitingRow.name || "").trim(),
          tournamentId: GL.tournamentId,
          status: "assigned",
          statusChangedAt: seatedAt,
          updatedAt: now,
          updatedAtServer: serverTimestamp()
        },
        { merge: true }
      );
    }

    if (prevUid && !isEmptyPerson(prevName)) {
      if (prevUid !== waitingUid) setSeatClearedNotification(tx, prevUid, now);
      const bumpJoinedAt = Number(payload.swapReturnedJoinedAt || 0) || now;
      tx.set(
        getAttendanceRef(db, GL.tournamentId, prevUid),
        {
          uid: prevUid,
          email: prevEmail,
          name: prevName,
          tournamentId: GL.tournamentId,
          status: "waiting",
          statusChangedAt: bumpJoinedAt,
          updatedAt: now,
          updatedAtServer: serverTimestamp()
        },
        { merge: true }
      );
    }
  }));

  await syncLayoutProjection(eventId, boxId);
}

async function redoClearSeatPayload(payload) {
  const targetSeatId = String(payload.targetSeatId || "").trim();
  const eventId = String(payload.eventId || "").trim();
  const boxId = String(payload.boxId || "").trim();
  const seatBefore = payload.seatBefore && typeof payload.seatBefore === "object" ? payload.seatBefore : null;
  if (!targetSeatId || !eventId || !boxId || !seatBefore) throw new Error("redo_clear_missing_seat");

  const seatRef = resolveUndoSeatRef({
    targetSeatId,
    eventId,
    boxId,
    firestoreDocId: payload.firestoreDocId
  });
  const now = Date.now();
  const prevUid = String(seatBefore.personUid || "").trim();
  const prevEmail = String(seatBefore.personEmail || "").trim();
  const prevName = String(seatBefore.person || "").trim();

  const otherRefs = getCandidateSeatRefsForPerson(
    db,
    GL.tournamentId,
    GL.globalSeats,
    { uid: prevUid, email: prevEmail, name: prevName },
    targetSeatId
  );
  // 이 사람이 예전에 남긴 대기 문서(들) — BLOCK 상태를 잃지 않으려면 새로 만들기
  // 전에 반드시 먼저 찾아봐야 한다.
  const prevWaitingRefs = !isEmptyPerson(prevName)
    ? findGlobalWaitingEntryRefs(db, GL.tournamentId, GL.globalWaiting, {
        uid: prevUid,
        email: prevEmail,
        name: prevName
      })
    : [];

  await runSerializedGlobalWaitingWrite(() => runFirestoreTransactionWithRetry(db, async (tx) => {
    const [seatSnap, ...otherSnaps] = await Promise.all([
      tx.get(seatRef),
      ...otherRefs.map((r) => tx.get(r))
    ]);
    if (!seatSnap?.exists()) throw new Error("seat_not_found");

    const prevWaitingSnaps = await Promise.all(prevWaitingRefs.map((r) => tx.get(r)));
    const prevExistingRows = prevWaitingSnaps
      .map((s, i) => (s.exists() ? { id: prevWaitingRefs[i].id, ...s.data() } : null))
      .filter(Boolean);

    let hasOtherSeat = false;

    if (!isEmptyPerson(prevName)) {
      hasOtherSeat = otherSnaps.some((docSnap) => {
        if (!docSnap.exists()) return false;
        const data = docSnap.data() || {};
        const dSeatId = String(data.seatId || "").trim();
        if (dSeatId === targetSeatId) return false;
        const dUid = String(data.personUid || "").trim();
        const dEmail = String(data.personEmail || "").trim();
        const dName = String(data.person || "").trim();
        const sameUser =
          (prevUid && dUid && prevUid === dUid) ||
          (prevEmail && dEmail && prevEmail === dEmail) ||
          (!prevUid && !prevEmail && prevName && dName === prevName);
        if (!sameUser) return false;
        return !isEmptyPerson(dName);
      });
    }

    tx.set(
      seatRef,
      {
        person: "비어있음",
        personUid: "",
        personEmail: "",
        seatedAt: null,
        status: "empty",
        updatedAt: now,
        updatedAtServer: serverTimestamp()
      },
      { merge: true }
    );

    if (!isEmptyPerson(prevName) && !hasOtherSeat) {
      const bumpJoinedAt = resolveReturnedJoinedAt(payload, now);
      const [newRow] = rebuildWaitingAfterSeatToWait(
        prevExistingRows,
        GL.tournamentId,
        { uid: prevUid, email: prevEmail, name: prevName },
        bumpJoinedAt,
        prevExistingRows[0]?.id || prevUid
          ? { id: prevExistingRows[0]?.id || `w_${prevUid}` }
          : {}
      );
      const { toSet, toDelete } = diffGlobalWaitingRows(prevExistingRows, [newRow]);
      for (const { id, data } of toSet) {
        tx.set(globalWaitingDocRef(db, GL.tournamentId, id), data, { merge: true });
      }
      for (const id of toDelete) {
        tx.delete(globalWaitingDocRef(db, GL.tournamentId, id));
      }
    }

    if (prevUid) {
      if (!hasOtherSeat) setSeatClearedNotification(tx, prevUid, now);
      tx.set(
        getAttendanceRef(db, GL.tournamentId, prevUid),
        {
          uid: prevUid,
          email: prevEmail,
          name: prevName,
          tournamentId: GL.tournamentId,
          status: hasOtherSeat ? "assigned" : "waiting",
          statusChangedAt: hasOtherSeat ? Number(seatBefore.seatedAt || 0) || now : resolveReturnedJoinedAt(payload, now),
          updatedAt: now,
          updatedAtServer: serverTimestamp()
        },
        { merge: true }
      );
    }
  }));

  await syncLayoutProjection(eventId, boxId);
}

async function redoAddSeatPayload(payload) {
  const snap =
    payload.seatSnapshot && typeof payload.seatSnapshot === "object" ? payload.seatSnapshot : {};
  const seatId = String(payload.seatId || snap.seatId || "").trim();
  const eventId = String(payload.eventId || snap.currentEventId || snap.mappedEventId || "").trim();
  const boxId = String(payload.boxId || snap.boxId || "").trim();
  if (!seatId || !eventId || !boxId) throw new Error("redo_add_seat_bad_ref");

  const seat = GL.globalSeats.find((s) => String(s?.seatId || "").trim() === seatId);
  const label = String(snap.label || seat?.label || seat?.no || seatId).trim();
  const order = Number(snap.order ?? snap.no ?? seat?.order ?? seat?.no ?? 0) || 0;
  const now = Date.now();

  await setDoc(
    resolveUndoSeatRef({
      seatId,
      targetSeatId: seatId,
      eventId,
      boxId,
      firestoreDocId: payload.firestoreDocId
    }),
    {
      seatId,
      label,
      no: Number(snap.no ?? order) || order,
      order,
      x: Number(snap.x ?? seat?.x ?? 0) || 0,
      y: Number(snap.y ?? seat?.y ?? 0) || 0,
      person: "비어있음",
      personUid: "",
      personEmail: "",
      seatedAt: null,
      status: "empty",
      tournamentId: GL.tournamentId,
      mappedEventId: eventId,
      currentEventId: eventId,
      boxId,
      sourceLayoutDocId: `${eventId}__${boxId}`,
      updatedAt: now,
      updatedAtServer: serverTimestamp()
    },
    { merge: true }
  );
  applySeatSnapshotToGlobalSeats(
    {
      ...snap,
      seatId,
      label,
      no: Number(snap.no ?? order) || order,
      order,
      x: Number(snap.x ?? seat?.x ?? 0) || 0,
      y: Number(snap.y ?? seat?.y ?? 0) || 0,
      person: "비어있음",
      personUid: "",
      personEmail: "",
      seatedAt: null,
      status: "empty",
      tournamentId: GL.tournamentId,
      mappedEventId: eventId,
      currentEventId: eventId,
      boxId,
      sourceLayoutDocId: `${eventId}__${boxId}`
    },
    payload.firestoreDocId
  );
  await syncLayoutProjection(eventId, boxId);
}

function finishUndoRedoUiRefresh(snap = null) {
  resetGlobalLayoutSelectionAfterUndo(snap);
  markGlobalLayoutLocalMutation();
  flushOptimisticGlobalLayoutUi();
  updateGlobalMetaToolbar();
}

/** 좌석 삭제 되돌리기/다시하기 — 그 좌석에 앉아 있던 사람의 출석·배치 배지도 같이 맞춘다 */
async function syncDeletedSeatOccupant(seatDoc = {}, seatInfo = {}, mode = "undo") {
  const uid = String(seatDoc.personUid || "").trim();
  const name = String(seatDoc.person || "").trim();
  if (!uid || isEmptyPerson(name)) return;
  const now = Date.now();
  const restoring = mode === "undo";
  const hasOtherSeat =
    !restoring &&
    (GL.globalSeats || []).some(
      (s) =>
        String(s?.seatId || "").trim() !== String(seatInfo.seatId || "").trim() &&
        String(s?.personUid || "").trim() === uid &&
        !isEmptyPerson(String(s?.person || "").trim())
    );
  try {
    await setDoc(
      getAttendanceRef(db, GL.tournamentId, uid),
      {
        uid,
        email: String(seatDoc.personEmail || "").trim(),
        name,
        tournamentId: GL.tournamentId,
        status: restoring || hasOtherSeat ? "assigned" : "waiting",
        statusChangedAt: restoring ? Number(seatDoc.seatedAt || 0) || now : now,
        updatedAt: now,
        updatedAtServer: serverTimestamp()
      },
      { merge: true }
    );
    if (restoring) {
      await setDoc(
        seatNotificationRef(uid),
        seatRestoredNotificationWrite(
          uid,
          { ...seatInfo, seatLabel: String(seatDoc.label ?? seatDoc.no ?? "").trim() },
          now
        ),
        { merge: true }
      );
    } else if (!hasOtherSeat) {
      await setDoc(
        seatNotificationRef(uid),
        buildSeatClearedNotificationWrite({ createdAt: now, updatedAtServer: serverTimestamp() }),
        { merge: true }
      );
    }
  } catch (err) {
    console.warn("syncDeletedSeatOccupant:", err);
  }
}

export async function undoLastGlobalAction() {
  if (!canManageGlobalLayoutOps()) return;
  const snap = popGlobalUndo();
  if (!snap) return;
  beginUndoRedoMutation();
  try {
    if (snap.kind === "add_seat") {
      const seatRef = resolveUndoSeatRef(snap);
      removeSeatFromGlobalLayoutLocal(snap);
      await deleteDoc(seatRef);
      await syncLayoutProjection(snap.eventId, snap.boxId);
    } else if (snap.kind === "assign") {
      await undoAssignPayload(snap);
      syncGlobalSeatFromAssignPayload(snap, "undo");
      syncGlobalWaitingFromPayload(snap, "undo");
    } else if (snap.kind === "clear_seat") {
      await undoClearSeatPayload(snap);
      syncGlobalSeatFromClearPayload(snap, "undo");
      syncGlobalWaitingFromPayload(snap, "undo");
    } else if (snap.kind === "delete_seat") {
      const d = snap.seatDoc && typeof snap.seatDoc === "object" ? snap.seatDoc : {};
      const sid = String(snap.seatId || d.seatId || "").trim();
      const eid = String(snap.eventId || d.currentEventId || d.mappedEventId || "").trim();
      const bid = String(snap.boxId || d.boxId || "").trim();
      if (!sid || !eid || !bid) throw new Error("undo_delete_bad_ref");
      const seatRef = resolveUndoSeatRef({
        seatId: sid,
        targetSeatId: sid,
        eventId: eid,
        boxId: bid,
        firestoreDocId: snap.firestoreDocId
      });
      await setDoc(seatRef, d, { merge: true });
      await syncDeletedSeatOccupant(d, { eventId: eid, boxId: bid, seatId: sid }, "undo");
      applySeatSnapshotToGlobalSeats(
        {
          ...d,
          seatId: sid,
          label: String(d.label ?? d.no ?? sid).trim(),
          order: Number(d.order ?? d.no ?? 0) || 0
        },
        snap.firestoreDocId
      );
      await syncLayoutProjection(eid, bid);
    } else if (snap.kind === "remove_waiting") {
      // 대기자 추가/삭제는 더 이상 배열 스냅샷으로 되돌릴 수 없다(문서 단위 저장으로 전환).
      throw new Error("undo_unavailable_remove_waiting");
    } else {
      throw new Error("undo_unknown_kind");
    }
    pushGlobalRedo(snap);
  } catch (err) {
    console.error("undoLastGlobalAction error:", err);
    restoreGlobalUndo(snap);
    alert("되돌리기에 실패했습니다.");
    updateGlobalMetaToolbar();
    return;
  } finally {
    endUndoRedoMutation();
  }

  finishUndoRedoUiRefresh(snap);
}

export async function redoLastGlobalAction() {
  if (!canManageGlobalLayoutOps()) return;
  const snap = popGlobalRedo();
  if (!snap) return;
  beginUndoRedoMutation();
  try {
    if (snap.kind === "add_seat") {
      await redoAddSeatPayload(snap);
    } else if (snap.kind === "assign") {
      await redoAssignPayload(snap);
      syncGlobalSeatFromAssignPayload(snap, "redo");
      syncGlobalWaitingFromPayload(snap, "redo");
    } else if (snap.kind === "clear_seat") {
      await redoClearSeatPayload(snap);
      syncGlobalSeatFromClearPayload(snap, "redo");
      syncGlobalWaitingFromPayload(snap, "redo");
    } else if (snap.kind === "delete_seat") {
      const d = snap.seatDoc && typeof snap.seatDoc === "object" ? snap.seatDoc : {};
      const sid = String(snap.seatId || d.seatId || "").trim();
      const eid = String(snap.eventId || d.currentEventId || d.mappedEventId || "").trim();
      const bid = String(snap.boxId || d.boxId || "").trim();
      if (!sid || !eid || !bid) throw new Error("redo_delete_bad_ref");
      const seatRef = resolveUndoSeatRef({
        seatId: sid,
        targetSeatId: sid,
        eventId: eid,
        boxId: bid,
        firestoreDocId: snap.firestoreDocId
      });
      await deleteDoc(seatRef);
      await syncDeletedSeatOccupant(d, { eventId: eid, boxId: bid, seatId: sid }, "redo");
      // undo의 add_seat 처리(removeSeatFromGlobalLayoutLocal)와 대칭 — 서버 스냅샷 도착 전에도 즉시 반영
      removeSeatFromGlobalLayoutLocal({ targetSeatId: sid, firestoreDocId: snap.firestoreDocId });
      await syncLayoutProjection(eid, bid);
    } else if (snap.kind === "remove_waiting") {
      throw new Error("redo_unavailable_remove_waiting");
    } else {
      throw new Error("redo_unknown_kind");
    }
    pushGlobalUndo(snap, { clearRedo: false });
  } catch (err) {
    console.error("redoLastGlobalAction error:", err);
    restoreGlobalRedo(snap);
    alert("앞으로 돌리기에 실패했습니다.");
    updateGlobalMetaToolbar();
    return;
  } finally {
    endUndoRedoMutation();
  }

  finishUndoRedoUiRefresh(snap);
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
          const snaps = await Promise.all(refs.map((r) => tx.get(r)));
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
