/** 다시실행(redo) — 배정·좌석 비우기·좌석 추가 되살리기 — fs-waiting-list-undo.js 에서 분리 */
import { db } from "../firebase.js";
import { serverTimestamp, setDoc } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { GL } from "./state.js";
import { getAttendanceRef, isEmptyPerson } from "./utils.js";
import { getCandidateSeatRefsForPerson } from "./seat-candidates.js";
import { rebuildWaitingAfterSeatToWait } from "./fs-waiting-merge.js";
import { runFirestoreTransactionWithRetry } from "../shared/firestore-transaction-retry.js";
import { globalWaitingDocRef } from "../shared/tournament-waiting-queue.js";
import { diffGlobalWaitingRows, findGlobalWaitingEntryRefs } from "./waiting-entry-refs.js";
import { syncLayoutProjection } from "./fs-layout-projection.js";
import { runSerializedGlobalWaitingWrite } from "./global-waiting-write-lock.js";
import {
  appendSeatShellFields,
  applySeatSnapshotToGlobalSeats,
  resolveAssignedSeatedAt,
  resolveReturnedJoinedAt,
  resolveUndoSeatRef,
  seatLabelForUndo,
  setSeatClearedNotification,
  setSeatRestoredNotification
} from "./fs-undo-redo-helpers.js";

export async function redoAssignPayload(payload) {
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

export async function redoClearSeatPayload(payload) {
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

export async function redoAddSeatPayload(payload) {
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
