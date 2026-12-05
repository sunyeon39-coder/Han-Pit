/**
 * 대기 행 → 배치도 Seat 드래그 앤 드롭 (PC 마우스 전용, HTML5 DnD).
 * 놓으면 "대기 선택 → Seat 클릭"과 똑같이 임시 배치(stagePendingSeatAssignment)만 하고,
 * 실제 저장은 기존처럼 배치확인/즉시확인에서 한다. 행의 draggable 속성은 panel-ui.js 가 붙인다.
 */
import { GL } from "./state.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import { resolveWaitingEntryById, getCurrentTournamentWaiting } from "./waiting.js";
import { stagePendingSeatAssignment } from "./pending-seat-assignments.js";
import { renderSeats, renderWaiting } from "./panel-ui.js";

const DRAG_MIME = "application/x-hanpit-waiting-id";
let dragWid = "";
let hoverBox = null;

function setHoverBox(box) {
  // 드래그 중 실시간 갱신이 className 을 다시 써도 강조가 돌아오게, 같은 칸이어도 다시 붙인다
  if (hoverBox === box) {
    box?.classList.add("is-drop-target");
    return;
  }
  hoverBox?.classList.remove("is-drop-target");
  hoverBox = box || null;
  hoverBox?.classList.add("is-drop-target");
}

function endDrag() {
  dragWid = "";
  setHoverBox(null);
  document.body.classList.remove("gl-wait-dragging");
  document.querySelectorAll(".wait-panel-row.is-dragging").forEach((el) => el.classList.remove("is-dragging"));
}

function seatBoxFromEvent(e) {
  const el = e.target instanceof Element ? e.target : null;
  return el?.closest?.(".pc-canvas .seat-box[data-seat-id]") || null;
}

export function bindWaitingDragDrop() {
  if (GL._waitingDragDropBound) return;
  GL._waitingDragDropBound = true;

  document.addEventListener("dragstart", (e) => {
    const el = e.target instanceof Element ? e.target : null;
    const row = el?.closest?.(".wait-panel-row[data-wid][draggable='true']");
    if (!row) return;
    if (!canManageGlobalLayoutOps() || row.classList.contains("is-blocked")) {
      e.preventDefault();
      return;
    }
    dragWid = String(row.getAttribute("data-wid") || "").trim();
    if (!dragWid) return;
    try {
      e.dataTransfer.effectAllowed = "copyMove";
      e.dataTransfer.setData(DRAG_MIME, dragWid);
      e.dataTransfer.setData("text/plain", row.querySelector(".seat-manage-name")?.textContent || dragWid);
    } catch {
      /* noop */
    }
    row.classList.add("is-dragging");
    document.body.classList.add("gl-wait-dragging");
  });

  document.addEventListener("dragend", endDrag);

  document.addEventListener("dragover", (e) => {
    if (!dragWid) return;
    const box = seatBoxFromEvent(e);
    setHoverBox(box);
    if (!box) return;
    e.preventDefault();
    try {
      e.dataTransfer.dropEffect = "move";
    } catch {
      /* noop */
    }
  });

  document.addEventListener("drop", (e) => {
    if (!dragWid) return;
    const box = seatBoxFromEvent(e);
    const wid = dragWid;
    endDrag();
    if (!box) return;
    e.preventDefault();
    const seatId = String(box.getAttribute("data-seat-id") || "").trim();
    const waiting = resolveWaitingEntryById(wid);
    if (!seatId || !waiting) return;
    if (waiting.blockChecked === true) {
      alert("BLOCK 체크된 대기자는 배치할 수 없습니다.");
      return;
    }
    if (!stagePendingSeatAssignment(seatId, waiting)) return;
    renderSeats(GL.globalSeats);
    renderWaiting(getCurrentTournamentWaiting());
  });
}
