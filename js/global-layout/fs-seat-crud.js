import { db } from "../firebase.js";
import { doc, setDoc, serverTimestamp } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { GL } from "./state.js";
import { buildGlobalSeatDocId } from "./utils.js";
import { getSeatById, refreshGlobalLayoutPcOpsPanel, renderSeats } from "./panel-ui.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
export { applyGlobalSeatRename, bulkMoveSeatsToCard, syncLayoutProjectionKeys } from "./fs-seat-rename-move.js";
export { deleteGlobalSeat } from "./fs-seat-delete.js";
export { addGlobalSeat, addGlobalSeatFromValues, addGlobalSeatQuick } from "./fs-seat-add.js";

/** 멀티 선택된 좌석을 같은 y(가로 일렬) 또는 같은 x(세로 일렬)로 맞춥니다. */
export async function alignSelectedGlobalSeats(axis = "") {
  const ax = String(axis || "").trim();
  if (ax !== "row" && ax !== "col") return;
  if (!canManageGlobalLayoutOps()) return;
  const ids = [...GL.selectedSeatIds];
  if (ids.length < 2) return;

  const seats = ids.map((id) => getSeatById(id)).filter(Boolean);
  if (seats.length < 2) return;

  const isRow = ax === "row";
  let sum = 0;
  for (const s of seats) {
    sum += isRow ? Number(s.y) || 0 : Number(s.x) || 0;
  }
  const aligned = Math.round(sum / seats.length);

  const updates = seats.map((s) => {
    const sid = String(s.seatId || "").trim();
    const x = isRow
      ? (Number.isFinite(Number(s.x)) ? Math.round(Number(s.x)) : 0)
      : aligned;
    const y = isRow
      ? aligned
      : (Number.isFinite(Number(s.y)) ? Math.round(Number(s.y)) : 0);
    return { sid, x, y };
  });

  for (const u of updates) {
    const s = getSeatById(u.sid);
    if (s) {
      s.x = u.x;
      s.y = u.y;
    }
  }
  renderSeats(GL.globalSeats);
  refreshGlobalLayoutPcOpsPanel();

  try {
    await Promise.all(updates.map((u) => saveSeatPosition(u.sid, u.x, u.y)));
  } catch (err) {
    console.error("alignSelectedGlobalSeats error:", err);
    alert("정렬 저장에 실패했습니다.");
  }
}

export async function saveSeatPosition(seatId = "", x = 0, y = 0) {
  const seat = getSeatById(seatId);
  if (!seat) return;
  const eventId = String(seat.currentEventId || seat.mappedEventId || "").trim();
  const boxId = String(seat.boxId || "").trim();
  if (!eventId || !boxId) return;
  const docId = buildGlobalSeatDocId(eventId, boxId, seatId);
  const rx = Math.max(0, Math.round(Number(x) || 0));
  const ry = Math.max(0, Math.round(Number(y) || 0));
  const prevX = seat.x;
  const prevY = seat.y;
  seat.x = rx;
  seat.y = ry;

  try {
    await setDoc(
      doc(db, "tournaments", GL.tournamentId, "global_seats", docId),
      {
        x: rx,
        y: ry,
        updatedAt: Date.now(),
        updatedAtServer: serverTimestamp()
      },
      { merge: true }
    );
  } catch (err) {
    seat.x = prevX;
    seat.y = prevY;
    throw err;
  }
}

