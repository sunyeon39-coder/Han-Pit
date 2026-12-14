/** 실행취소·다시실행 공통 보조 — 좌석/대기 로컬 반영, 시간 계산, 좌석 알림 문서 — fs-waiting-list-undo.js 에서 분리 */
import { db } from "../firebase.js";
import { doc, serverTimestamp } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { buildSeatAssignedNotificationWrite, buildSeatAssignedTargetUrl, buildSeatClearedNotificationWrite } from "../shared/seat-notification-push.js";
import { GL } from "./state.js";
import { isEmptyPerson, resolveGlobalSeatDocRefForUndo } from "./utils.js";
import { rebuildWaitingAfterSeatToWait } from "./fs-waiting-merge.js";
import { replaceGlobalWaitingLocal } from "./waiting.js";
import { clearMyWaitingPick } from "./waiting-picks.js";
import { markGlobalLayoutLocalMutation, markSkipSeatRecovery } from "./layout-mutation-guard.js";

export function resolveUndoSeatRef(payload = {}) {
  const ref = resolveGlobalSeatDocRefForUndo(payload, GL.tournamentId);
  if (!ref) throw new Error("seat_not_found");
  return ref;
}

export function removeSeatFromGlobalLayoutLocal(payload = {}) {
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

export function resetGlobalLayoutSelectionAfterUndo(snap = null) {
  if (!snap || typeof snap !== "object") return;
  if (snap.kind === "assign" || snap.kind === "clear_seat" || snap.kind === "add_seat") {
    GL.selectedWaitingId = "";
    void clearMyWaitingPick();
  }
}

export function appendSeatShellFields(fields = {}, payload = {}) {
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

export function resolveAssignedSeatedAt(payload = {}, fallbackMs = Date.now()) {
  const ms = Number(payload.assignedSeatedAt || payload.assignSeatedAt || 0);
  return Number.isFinite(ms) && ms > 0 ? ms : fallbackMs;
}

export function resolveWaitingJoinedAt(payload = {}, waitingRow = {}, fallbackMs = Date.now()) {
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

export function resolveReturnedJoinedAt(payload = {}, fallbackMs = Date.now()) {
  const ms = Number(payload.returnedJoinedAt || 0);
  if (Number.isFinite(ms) && ms > 0) return ms;
  return fallbackMs;
}

export function beginUndoRedoMutation() {
  markGlobalLayoutLocalMutation();
  markSkipSeatRecovery();
  GL.waitingMutationInFlight = true;
}

export function endUndoRedoMutation() {
  GL.waitingMutationInFlight = false;
}

export function applySeatSnapshotToGlobalSeats(snapshot = {}, firestoreDocId = "") {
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

export function syncGlobalSeatFromAssignPayload(payload = {}, mode = "undo") {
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

export function syncGlobalSeatFromClearPayload(payload = {}, mode = "undo") {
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

export function syncGlobalWaitingFromPayload(payload = {}, mode = "undo") {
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
export function seatNotificationRef(uid) {
  return doc(db, "layout_notifications", String(uid || "").trim());
}

export function seatLabelForUndo(seatId = "", fallback = "") {
  const sid = String(seatId || "").trim();
  const seat = (GL.globalSeats || []).find((s) => String(s?.seatId || "").trim() === sid);
  return String(seat?.label || seat?.no || fallback || "").trim();
}

export function seatRestoredNotificationWrite(uid, { eventId = "", boxId = "", seatId = "", seatLabel = "" } = {}, now = Date.now()) {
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

export function setSeatClearedNotification(tx, uid, now = Date.now()) {
  const u = String(uid || "").trim();
  if (!u) return;
  tx.set(
    seatNotificationRef(u),
    buildSeatClearedNotificationWrite({ createdAt: now, updatedAtServer: serverTimestamp() }),
    { merge: true }
  );
}

export function setSeatRestoredNotification(tx, uid, seatInfo = {}, now = Date.now()) {
  const u = String(uid || "").trim();
  if (!u) return;
  tx.set(seatNotificationRef(u), seatRestoredNotificationWrite(u, seatInfo, now), { merge: true });
}
