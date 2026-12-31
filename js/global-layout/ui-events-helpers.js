/** 통합 배치도 이벤트 공통 보조 — 실패 안내 문구, 다중 선택 판단, 캔버스 좌석 선택 — ui-events.js 에서 분리 */
import { GL } from "./state.js";

export const GLOBAL_SEAT_DOUBLE_ACTIVATE_MS = 350;

export function seatWriteFailureMessage(err, fallback = "저장에 실패했습니다.") {
  const msg = String(err?.message || "").trim();
  if (msg === "seat_unassigned") return "이벤트가 지정되지 않은 Seat 입니다. 「Seat 배치」에서 이벤트를 먼저 지정해 주세요.";
  if (msg === "seat_mutation_busy") return "다른 좌석 저장이 끝나지 않았습니다. 잠시 후 다시 시도해 주세요.";
  if (msg === "write_timeout") return "저장 응답이 없어 취소했습니다. 화면 아래 '연결 새로고침'을 눌러 주세요.";
  return fallback + assignSeatFailureHint(err);
}

export function assignSeatFailureHint(err) {
  const code = String(err?.code || "").trim();
  if (code === "resource-exhausted") {
    return "\n\nFirestore 요청 한도를 초과했습니다. 10~30초 후 다시 시도해 주세요.";
  }
  if (code === "failed-precondition" || code === "unavailable") {
    return "\n\n네트워크·Safari 연결 문제이거나 저장 순서 오류일 수 있습니다. 잠시 후 다시 시도해 주세요.";
  }
  return "";
}

export function isMultiSelectPointer(e) {
  return !!(e && (e.ctrlKey || e.metaKey));
}

export function findSeatBoxEl(innerRoot, seatId) {
  const sid = String(seatId || "").trim();
  if (!sid || !innerRoot) return null;
  return (
    Array.from(innerRoot.querySelectorAll(".seat-box[data-seat-id]")).find(
      (node) => String(node.getAttribute("data-seat-id") || "").trim() === sid
    ) || null
  );
}

export function applyCanvasSeatSelectionClick(seatId, multi) {
  const sid = String(seatId || "").trim();
  if (!sid) return;
  if (multi) {
    if (GL.selectedSeatIds.has(sid)) GL.selectedSeatIds.delete(sid);
    else GL.selectedSeatIds.add(sid);
    return;
  }
  if (GL.selectedSeatIds.size === 1 && GL.selectedSeatIds.has(sid)) {
    GL.selectedSeatIds.clear();
  } else {
    GL.selectedSeatIds.clear();
    GL.selectedSeatIds.add(sid);
  }
}
