/**
 * 선택한 Seat 의 카드(이벤트) 한 번에 바꾸기 — 캔버스에서 ⌘/Ctrl+클릭으로 고른 Seat 들.
 * 상단 막대 「카드 변경 (N)」 → 카드 목록에서 하나 고르기.
 * Seat 하나 바꾸기(Seat 수정 창)와 같은 경로(applyGlobalSeatRename)를 Seat 마다 차례로 돈다
 * — 앉아 있는 사람은 그대로 자리에 남고, 출석·알림도 새 카드로 바뀐다.
 */
import { canManageGlobalLayoutOps } from "./ops-access.js";
import { GL } from "./state.js";
import { escapeHtml, isEmptyPerson } from "./utils.js";
import { applyGlobalSeatRename } from "./fs-seat-crud.js";
import { getSeatAddEventOptions, resolveSeatAddBoxForEvent } from "./seat-add-event-picker.js";
import { getSelectedSeats } from "./bulk-seat-delete.js";
import { flushOptimisticGlobalLayoutUi } from "./optimistic-seat-mutation.js";
import { showToast } from "../shared/toast.js";

let root = null;
let running = false;

function seatLabel(s) {
  return String(s?.label ?? s?.no ?? "").trim() || "-";
}

function close() {
  root?.remove();
  root = null;
  document.removeEventListener("keydown", onKey, true);
}

function onKey(e) {
  if (e.key === "Escape" && root) {
    e.stopPropagation();
    close();
  }
}

export async function openBulkSeatCardModal() {
  if (running || !canManageGlobalLayoutOps()) return;
  const seats = getSelectedSeats();
  if (!seats.length) return;
  close();
  root = document.createElement("div");
  root.className = "gl-insight-modal gl-bulk-card-modal";
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.innerHTML = `
    <div class="gl-insight-modal__backdrop" data-bc-close></div>
    <div class="gl-insight-modal__card">
      <div class="gl-insight-modal__head">
        <h2 class="gl-insight-modal__title">카드 변경 · Seat ${seats.length}개</h2>
        <button type="button" class="gl-insight-modal__x" data-bc-close aria-label="닫기">✕</button>
      </div>
      <div class="gl-insight-modal__body"><p class="gl-insight-empty">카드 목록을 불러오는 중…</p></div>
    </div>`;
  root.addEventListener("click", onClick);
  document.addEventListener("keydown", onKey, true);
  document.body.appendChild(root);

  let options = [];
  try {
    options = await getSeatAddEventOptions();
  } catch (err) {
    console.warn("bulk card options:", err);
  }
  if (!root) return;
  const body = root.querySelector(".gl-insight-modal__body");
  const labels = seats.map(seatLabel);
  const shown = labels.length > 14 ? `${labels.slice(0, 14).join(", ")} 외 ${labels.length - 14}개` : labels.join(", ");
  if (!options.length) {
    body.innerHTML = `<p class="gl-insight-empty">카드가 없습니다. index「카드 관리」에서 먼저 만들어 주세요.</p>`;
    return;
  }
  const countOn = (id) => seats.filter((s) => String(s.currentEventId || s.mappedEventId || "").trim() === id).length;
  body.innerHTML = `
    <p class="gl-bc-seats">SEAT ${escapeHtml(shown)}</p>
    <ul class="gl-bc-list">
      ${options
        .map((o) => {
          const n = countOn(o.id);
          return `<li><button type="button" class="gl-bc-opt" data-bc-pick="${escapeHtml(o.id)}" data-bc-box="${escapeHtml(o.boxId)}" data-bc-label="${escapeHtml(o.label)}">
            <b>${escapeHtml(o.label)}</b>
            <span>${escapeHtml(o.title && o.title !== o.label ? o.title : "")}${o.boxId ? ` · Box ${escapeHtml(o.boxId)}` : ""}</span>
            ${n ? `<em>${n === seats.length ? "모두 이 카드" : `${n}개 이 카드`}</em>` : ""}
          </button></li>`;
        })
        .join("")}
    </ul>`;
}

function onClick(e) {
  if (e.target.closest("[data-bc-close]")) {
    close();
    return;
  }
  const opt = e.target.closest("[data-bc-pick]");
  if (!opt) return;
  const eventId = String(opt.getAttribute("data-bc-pick") || "");
  const boxId = resolveSeatAddBoxForEvent(eventId, opt.getAttribute("data-bc-box") || "") || String(opt.getAttribute("data-bc-box") || "");
  const label = String(opt.getAttribute("data-bc-label") || eventId);
  void applyCardToSelected(eventId, boxId, label);
}

async function applyCardToSelected(eventId, boxId, cardLabel) {
  if (!eventId || !boxId) {
    window.alert("이 카드의 Box ID 를 찾지 못했습니다. index「카드 관리」에서 확인해 주세요.");
    return;
  }
  const seats = getSelectedSeats();
  const targets = seats.filter(
    (s) => !(String(s.currentEventId || s.mappedEventId || "").trim() === eventId && String(s.boxId || "").trim() === boxId)
  );
  if (!targets.length) {
    showToast(`선택한 Seat 은 모두 이미 ${cardLabel} 카드예요.`);
    close();
    return;
  }
  const seated = targets.filter((s) => !isEmptyPerson(String(s.person || "").trim())).length;
  if (
    !window.confirm(
      `Seat ${targets.length}개를 「${cardLabel}」 카드로 바꿀까요?` +
        (targets.length < seats.length ? `\n(${seats.length - targets.length}개는 이미 이 카드라 그대로)` : "") +
        (seated ? `\n앉아 있는 ${seated}명은 자리에 그대로 있고, 새 카드로 알림이 갑니다.` : "")
    )
  ) {
    return;
  }
  close();
  running = true;
  let done = 0;
  const failed = [];
  showToast(`카드 변경 중… (0/${targets.length})`, { durationMs: 1500 });
  try {
    // 한 Seat 씩 — 문서 옮기기(새 문서 쓰기 + 옛 문서 지우기)와 배치 보호 가드가 Seat 마다 걸린다
    for (const s of targets) {
      const sid = String(s.seatId || "").trim();
      try {
        const res = await applyGlobalSeatRename(sid, seatLabel(s), eventId, boxId);
        if (res?.ok) done += 1;
        else failed.push(seatLabel(s));
      } catch (err) {
        console.error("bulk card change:", sid, err);
        failed.push(seatLabel(s));
      }
      if ((done + failed.length) % 5 === 0 && done + failed.length < targets.length) {
        showToast(`카드 변경 중… (${done + failed.length}/${targets.length})`, { durationMs: 1500 });
      }
    }
  } finally {
    running = false;
    if (!failed.length) GL.selectedSeatIds.clear();
    flushOptimisticGlobalLayoutUi();
  }
  if (failed.length) {
    window.alert(`Seat ${done}개는 「${cardLabel}」로 바꿨지만 ${failed.length}개는 실패했어요.\n(SEAT ${failed.join(", ")})`);
  } else {
    showToast(`Seat ${done}개를 「${cardLabel}」 카드로 바꿨어요.`);
  }
}
