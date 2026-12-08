/**
 * 선택한 Seat 한 번에 삭제 — 캔버스에서 ⌘/Ctrl+클릭으로 고른 Seat 들.
 * 상단 막대 「선택 삭제 (N)」 버튼 · Delete/Backspace 키.
 *  - 앉아 있는 사람은 🧹 비우기와 같은 경로로 먼저 빼서 대기로 돌려보낸 뒤 삭제
 *  - 이 화면의 임시 배치(배치확인 전)는 취소
 */
import { GL } from "./state.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import { isEmptyPerson } from "./utils.js";
import { clearSeat } from "./fs-clear-global-seat.js";
import { deleteGlobalSeat, syncLayoutProjectionKeys } from "./fs-seat-crud.js";
import { cancelPendingSeatAssignment } from "./pending-seat-assignments.js";
import { flushOptimisticGlobalLayoutUi } from "./optimistic-seat-mutation.js";
import { seatAlertKind } from "../shared/seat-alert.js";
import { showToast } from "../shared/toast.js";
import { waitForSeatMutationIdle } from "./layout-mutation-guard.js";

let running = false;

function seatLabel(s) {
  return String(s?.label ?? s?.no ?? "").trim() || "-";
}

/** GL.selectedSeatIds(seatId 또는 문서 ID) → Seat 목록 */
export function getSelectedSeats() {
  const out = [];
  const seen = new Set();
  for (const key of GL.selectedSeatIds || []) {
    const k = String(key || "").trim();
    const seat = (GL.globalSeats || []).find(
      (s) => String(s.seatId || "").trim() === k || String(s.__firestoreDocId || "").trim() === k
    );
    const sid = String(seat?.seatId || "").trim();
    if (!seat || !sid || seen.has(sid)) continue;
    seen.add(sid);
    out.push(seat);
  }
  return out.sort((a, b) => seatLabel(a).localeCompare(seatLabel(b), "ko", { numeric: true }));
}

function buildConfirmText(seats) {
  const occupied = seats.filter((s) => !isEmptyPerson(String(s.person || "").trim()));
  const pending = seats.filter((s) => GL.pendingSeatAssignments?.has(String(s.seatId || "").trim()));
  const alerted = seats.filter((s) => seatAlertKind(s));
  const labels = seats.map((s) => seatLabel(s));
  const shown = labels.length > 12 ? `${labels.slice(0, 12).join(", ")} 외 ${labels.length - 12}개` : labels.join(", ");
  const lines = [`Seat ${seats.length}개를 삭제할까요?`, `(SEAT ${shown})`, ""];
  if (occupied.length) {
    const names = occupied.map((s) => String(s.person || "").trim());
    const nameText = names.length > 6 ? `${names.slice(0, 6).join(", ")} 외 ${names.length - 6}명` : names.join(", ");
    lines.push(`· 앉아 있는 ${occupied.length}명은 대기로 돌아갑니다: ${nameText}`);
  }
  if (pending.length) lines.push(`· 임시 배치 ${pending.length}건은 취소됩니다.`);
  if (alerted.length) lines.push(`· 비상/Break 표시 중인 Seat ${alerted.length}개가 포함돼 있어요.`);
  if (!occupied.length && !pending.length && !alerted.length) lines.push("· 모두 빈 Seat 이에요.");
  return lines.join("\n");
}

/* 확인 직후 화면에서 바로 숨김 — 실제 삭제는 뒤에서 이어진다 */
let hideStyle = null;
function hideSeatsNow(ids) {
  if (!hideStyle?.isConnected) {
    hideStyle = document.createElement("style");
    hideStyle.dataset.bulkDeleteHide = "";
    document.head.appendChild(hideStyle);
  }
  const sel = ids.flatMap((id) => {
    const e = CSS.escape(id);
    return [`.seat-box[data-seat-id="${e}"]`, `.seat-manage-row[data-select-seat="${e}"]`];
  });
  hideStyle.textContent = sel.length ? `${sel.join(",")}{display:none!important}` : "";
}

const DELETE_CONCURRENCY = 8;

async function runPool(items, limit, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const item = items[i++];
      await fn(item);
    }
  });
  await Promise.all(workers);
}

export async function deleteSelectedSeats() {
  if (running || !canManageGlobalLayoutOps()) return false;
  const seats = getSelectedSeats();
  if (!seats.length) return false;
  if (!window.confirm(buildConfirmText(seats))) return false;

  running = true;
  const ids = seats.map((s) => String(s.seatId || "").trim());
  hideSeatsNow(ids);
  GL.selectedSeatIds.clear();
  for (const sid of ids) cancelPendingSeatAssignment(sid);
  showToast(`Seat ${seats.length}개 삭제 중…`, { durationMs: 1500 });

  const failed = [];
  let done = 0;
  try {
    // 1) 앉아 있는 사람 먼저 대기로 — 대기 목록을 같이 고치는 쓰기라 한 명씩
    for (const seat of seats) {
      const sid = String(seat.seatId || "").trim();
      const live = (GL.globalSeats || []).find((s) => String(s.seatId || "").trim() === sid);
      if (!live || isEmptyPerson(String(live.person || "").trim())) continue;
      try {
        await clearSeat(sid);
      } catch (err) {
        console.error("bulk clear seat:", sid, err);
        failed.push(sid);
        continue;
      }
      // clearSeat 은 Seat 문서를 못 찾으면 조용히 끝난다 — 사람이 그대로 앉아 있으면 지우지 않는다
      // (그대로 지우면 그 사람이 대기 목록으로 돌아가지 못한다)
      const after = (GL.globalSeats || []).find((s) => String(s.seatId || "").trim() === sid);
      if (after && !isEmptyPerson(String(after.person || "").trim())) failed.push(sid);
    }
    await waitForSeatMutationIdle();

    // 2) Seat 문서 삭제 — 서로 다른 문서라 동시에, 배치 요약은 끝에 한 번씩
    const targets = seats.filter((s) => !failed.includes(String(s.seatId || "").trim()));
    const projectionKeys = new Set();
    GL.seatMutationInFlight = true;
    try {
      await runPool(targets, DELETE_CONCURRENCY, async (seat) => {
        const sid = String(seat.seatId || "").trim();
        try {
          await deleteGlobalSeat(sid, {
            firestoreDocId: String(seat.__firestoreDocId || "").trim(),
            bulk: true,
            projectionKeysOut: projectionKeys
          });
          done += 1;
        } catch (err) {
          console.error("bulk delete seat:", sid, err);
          failed.push(sid);
        }
      });
    } finally {
      GL.seatMutationInFlight = false;
    }
    await syncLayoutProjectionKeys(projectionKeys);
  } finally {
    running = false;
    // 숨김 해제 — 삭제된 Seat 은 목록에서 빠져 다시 그려지지 않고, 실패한 Seat 은 다시 보인다
    hideSeatsNow([]);
    flushOptimisticGlobalLayoutUi();
  }
  if (failed.length) {
    const labels = seats.filter((s) => failed.includes(String(s.seatId || "").trim())).map(seatLabel);
    window.alert(`Seat ${done}개는 삭제했지만 ${failed.length}개는 실패했어요.\n(SEAT ${labels.join(", ")})\n다시 시도해 주세요.`);
  } else {
    showToast(`Seat ${done}개를 삭제했어요.`);
  }
  return true;
}
