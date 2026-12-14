import { db } from "../firebase.js";
import { deleteDoc, setDoc, serverTimestamp } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { buildSeatClearedNotificationWrite } from "../shared/seat-notification-push.js";
import { GL } from "./state.js";
import { getAttendanceRef, isEmptyPerson } from "./utils.js";
import { runFirestoreTransactionWithRetry } from "../shared/firestore-transaction-retry.js";
import { globalWaitingDocRef } from "../shared/tournament-waiting-queue.js";

import { findGlobalWaitingEntryRefs } from "./waiting-entry-refs.js";
import { flushOptimisticGlobalLayoutUi } from "./optimistic-seat-mutation.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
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
import { markGlobalLayoutLocalMutation } from "./layout-mutation-guard.js";
import { runSerializedGlobalWaitingWrite } from "./global-waiting-write-lock.js";
import {
  appendSeatShellFields,
  applySeatSnapshotToGlobalSeats,
  beginUndoRedoMutation,
  endUndoRedoMutation,
  removeSeatFromGlobalLayoutLocal,
  resetGlobalLayoutSelectionAfterUndo,
  resolveUndoSeatRef,
  resolveWaitingJoinedAt,
  seatLabelForUndo,
  seatNotificationRef,
  seatRestoredNotificationWrite,
  setSeatClearedNotification,
  setSeatRestoredNotification,
  syncGlobalSeatFromAssignPayload,
  syncGlobalSeatFromClearPayload,
  syncGlobalWaitingFromPayload
} from "./fs-undo-redo-helpers.js";
import { redoAddSeatPayload, redoAssignPayload, redoClearSeatPayload } from "./fs-redo-payloads.js";

export {
  addManualWaiting,
  addManualWaitingByName,
  removeManualWaiting,
  setWaitingBlocked
} from "./fs-manual-waiting.js";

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

