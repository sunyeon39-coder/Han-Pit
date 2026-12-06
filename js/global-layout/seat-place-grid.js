/**
 * Seat 배치 칸 (관리자 · PC 캔버스)
 *
 * 「Seat 배치」를 켜면 캔버스 전체에 Seat 크기의 점선 칸이 깔리고, 빈 칸을 누르면 그 자리에
 * 새 Seat 을 만든다(예전엔 새 Seat 이 항상 왼쪽 위 (0,0)에 생겼다).
 * - 이미 있는 Seat 은 위치를 전혀 건드리지 않는다. Seat 과 겹치는 칸은 비활성으로 흐리게만 보인다.
 * - 칸은 캔버스 레이어(.canvas-inner) 안에 그려서 화면 이동·확대와 함께 움직인다.
 * - 빈 영역 드래그(화면 이동)는 그대로 — 거의 움직이지 않은 클릭일 때만 칸 클릭으로 본다
 *   (canvas-viewport.js 의 이동 세션 끝에서 handleSeatPlaceCellTap 호출).
 */
import { GL } from "./state.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import { escapeHtml } from "./utils.js";
import { layoutIsMobile } from "../layout/layout-main-route-env.js";
import { getDefaultEventBoxForNewSeat } from "./panel-ui.js";
import { getSeatAddEventsCache } from "./seat-add-event-picker.js";

/** 칸 안쪽 여백 — Seat 은 칸 왼쪽 위에서 이만큼 들어가 놓인다 */
const CELL_INSET = 5;
const FALLBACK_SEAT_W = 108;
const FALLBACK_SEAT_H = 78;
/** Seat 오른쪽·아래로 몇 칸 더 깔지 */
const EXTRA_CELLS = 4;

let popEl = null;

export function isSeatPlaceMode() {
  return GL.seatPlaceMode === true;
}

export function setSeatPlaceMode(on) {
  GL.seatPlaceMode = Boolean(on) && canManageGlobalLayoutOps() && !layoutIsMobile();
  if (!GL.seatPlaceMode) closePlacePopover();
  document.body.classList.toggle("gl-seat-place-mode", GL.seatPlaceMode);
  renderSeatPlaceGrid();
  syncPlaceToggleButton();
}

export function toggleSeatPlaceMode() {
  setSeatPlaceMode(!isSeatPlaceMode());
}

function syncPlaceToggleButton() {
  const btn = document.querySelector("[data-place-toggle]");
  if (!btn) return;
  btn.classList.toggle("is-active", isSeatPlaceMode());
  btn.setAttribute("aria-pressed", isSeatPlaceMode() ? "true" : "false");
  btn.hidden = !canManageGlobalLayoutOps() || layoutIsMobile();
}

function getInner() {
  return GL.app?.querySelector(".pc-canvas .canvas-inner") || null;
}

/** 지금 캔버스 Seat 들의 위치·크기 (style left/top + 실제 크기) */
function seatRects(inner) {
  return [...inner.querySelectorAll(".seat-box[data-seat-id]")].map((box) => ({
    x: Number.parseFloat(box.style.left || "0") || 0,
    y: Number.parseFloat(box.style.top || "0") || 0,
    w: box.offsetWidth || FALLBACK_SEAT_W,
    h: box.offsetHeight || FALLBACK_SEAT_H
  }));
}

function median(nums, fallback) {
  const a = nums.filter((n) => n > 0).sort((p, q) => p - q);
  return a.length ? a[Math.floor(a.length / 2)] : fallback;
}

/**
 * 칸 크기·시작점 — 지금 놓인 Seat 들의 간격에 맞춘다.
 * 칸 간격 = 가로(세로)로 이웃한 Seat 사이 거리의 중앙값(없으면 Seat 크기 + 여백),
 * 시작점 = 가장 왼쪽 위 Seat 이 칸 안에 딱 들어가도록 맞춘 위치.
 * 그래서 새 Seat 이 기존 Seat 줄·열과 나란히 놓인다.
 */
function gridGeometry(rects) {
  const seatW = Math.round(median(rects.map((r) => r.w), FALLBACK_SEAT_W));
  const seatH = Math.round(median(rects.map((r) => r.h), FALLBACK_SEAT_H));
  const minW = seatW + CELL_INSET * 2;
  const minH = seatH + CELL_INSET * 2;
  const dxs = [];
  const dys = [];
  for (const a of rects) {
    for (const b of rects) {
      if (a === b) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      // 같은 줄(높이 차가 Seat 절반 미만)에서 오른쪽 바로 옆
      if (Math.abs(dy) < seatH / 2 && dx >= seatW && dx < seatW * 2) dxs.push(dx);
      // 같은 열에서 바로 아래
      if (Math.abs(dx) < seatW / 2 && dy >= seatH && dy < seatH * 2) dys.push(dy);
    }
  }
  const w = Math.max(minW, Math.round(median(dxs, minW)));
  const h = Math.max(minH, Math.round(median(dys, minH)));
  let ox = 0;
  let oy = 0;
  if (rects.length) {
    const leftmost = Math.min(...rects.map((r) => r.x));
    const topmost = Math.min(...rects.map((r) => r.y));
    ox = (((leftmost - CELL_INSET) % w) + w) % w;
    oy = (((topmost - CELL_INSET) % h) + h) % h;
  }
  return { w, h, ox, oy, seatW, seatH };
}

function overlaps(a, b) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

export function renderSeatPlaceGrid() {
  const inner = getInner();
  if (!inner) return;
  let layer = inner.querySelector(":scope > .gl-place-layer");
  if (!isSeatPlaceMode()) {
    layer?.remove();
    return;
  }
  if (!layer) {
    layer = document.createElement("div");
    layer.className = "gl-place-layer";
  }
  // Seat 아래(맨 앞)에 깐다
  if (inner.firstChild !== layer) inner.insertBefore(layer, inner.firstChild);

  const rects = seatRects(inner);
  const { w, h, ox, oy, seatW, seatH } = gridGeometry(rects);
  const maxRight = Math.max(0, ...rects.map((r) => r.x + r.w));
  const maxBottom = Math.max(0, ...rects.map((r) => r.y + r.h));
  const cols = Math.max(Math.ceil(inner.clientWidth / w), Math.ceil((maxRight - ox) / w) + EXTRA_CELLS);
  const rows = Math.max(Math.ceil(inner.clientHeight / h), Math.ceil((maxBottom - oy) / h) + EXTRA_CELLS);

  const parts = [];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const cell = { x: ox + c * w, y: oy + r * h, w, h };
      // 새 Seat 이 놓일 자리(보통 Seat 크기)가 기존 Seat 과 겹치면 못 쓰는 칸
      const seatArea = { x: cell.x + CELL_INSET, y: cell.y + CELL_INSET, w: seatW, h: seatH };
      const taken = rects.some((s) => overlaps(seatArea, s));
      parts.push(
        `<div class="gl-place-cell${taken ? " is-taken" : ""}" style="left:${cell.x}px;top:${cell.y}px;width:${w}px;height:${h}px"` +
          (taken ? "" : ` data-place-x="${cell.x + CELL_INSET}" data-place-y="${cell.y + CELL_INSET}"`) +
          `></div>`
      );
    }
  }
  layer.style.width = `${ox + cols * w}px`;
  layer.style.height = `${oy + rows * h}px`;
  layer.innerHTML = parts.join("");
}

/* ---------------- 칸 클릭 → 라벨 입력 ---------------- */

function nextSeatLabel() {
  const nums = (GL.globalSeats || [])
    .map((s) => Number.parseInt(String(s?.label ?? "").trim(), 10))
    .filter((n) => Number.isFinite(n));
  return String(nums.length ? Math.max(...nums) + 1 : (GL.globalSeats || []).length + 1);
}

/** 오른쪽 패널 Seat 추가 칸에서 고른 카드·Box (없으면 기본값) */
function currentEventBox() {
  const fallback = getDefaultEventBoxForNewSeat();
  const eventId = String(document.getElementById("seatEventInput")?.value || "").trim() || fallback.eventId;
  const boxId = String(document.getElementById("seatBoxInput")?.value || "").trim() || fallback.boxId;
  const ev = getSeatAddEventsCache().find((e) => String(e?.id || "").trim() === eventId);
  return { eventId, boxId, title: String(ev?.title || "").trim() || eventId };
}

function closePlacePopover() {
  popEl?.remove();
  popEl = null;
  getInner()?.querySelectorAll(".gl-place-cell.is-picked").forEach((c) => c.classList.remove("is-picked"));
  document.removeEventListener("pointerdown", onOutsidePointer, true);
}

function onOutsidePointer(e) {
  if (popEl && !popEl.contains(e.target)) closePlacePopover();
}

/**
 * 캔버스 빈 영역을 (드래그 없이) 눌렀을 때 — canvas-viewport.js 가 부른다.
 * 처리했으면 true.
 */
export function handleSeatPlaceCellTap(target) {
  if (!isSeatPlaceMode() || !canManageGlobalLayoutOps()) return false;
  const cell = target?.closest?.(".gl-place-cell[data-place-x]");
  if (!cell) return false;
  openPlacePopover(cell);
  return true;
}

function openPlacePopover(cell) {
  closePlacePopover();
  const x = Number(cell.getAttribute("data-place-x")) || 0;
  const y = Number(cell.getAttribute("data-place-y")) || 0;
  cell.classList.add("is-picked");
  const eb = currentEventBox();
  const typed = String(document.getElementById("seatLabelInput")?.value || "").trim();

  popEl = document.createElement("form");
  popEl.className = "gl-place-pop";
  popEl.innerHTML = `
    <div class="gl-place-pop__head">새 Seat</div>
    <label class="gl-place-pop__field">
      <span>SEAT</span>
      <input type="text" name="label" value="${escapeHtml(typed || nextSeatLabel())}" autocomplete="off" maxlength="20" />
    </label>
    <div class="gl-place-pop__meta" title="오른쪽 패널 Seat 추가에서 고른 카드">카드 ${escapeHtml(eb.title || "-")} · Box ${escapeHtml(eb.boxId || "-")}</div>
    <div class="gl-place-pop__actions">
      <button type="button" class="pill-inline" data-place-cancel>취소</button>
      <button type="submit" class="pill-inline primary">만들기</button>
    </div>`;
  document.body.appendChild(popEl);

  // 칸 바로 옆(화면 좌표)에 띄우되 화면 밖으로 나가지 않게
  const r = cell.getBoundingClientRect();
  const pw = popEl.offsetWidth;
  const ph = popEl.offsetHeight;
  let left = r.right + 8;
  if (left + pw > window.innerWidth - 8) left = Math.max(8, r.left - pw - 8);
  let top = Math.min(Math.max(8, r.top), window.innerHeight - ph - 8);
  popEl.style.left = `${left}px`;
  popEl.style.top = `${top}px`;

  const input = popEl.querySelector("input[name=label]");
  input?.focus();
  input?.select();

  popEl.querySelector("[data-place-cancel]")?.addEventListener("click", closePlacePopover);
  popEl.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      closePlacePopover();
    }
  });
  popEl.addEventListener("submit", async (e) => {
    e.preventDefault();
    const label = String(input?.value || "").trim();
    if (!label) {
      input?.focus();
      return;
    }
    const { eventId, boxId } = currentEventBox();
    closePlacePopover();
    const { addGlobalSeatFromValues } = await import("./firestore-ops.js");
    try {
      await addGlobalSeatFromValues({ label, eventId, boxId, x, y });
    } catch (err) {
      console.error("seat place add:", err);
      alert("Seat 추가에 실패했습니다.");
    }
    renderSeatPlaceGrid();
  });
  setTimeout(() => document.addEventListener("pointerdown", onOutsidePointer, true), 0);
}

/* 배치 모드에서 Esc → 모드 끄기 (입력 창이 열려 있으면 창만 닫힘) */
window.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !isSeatPlaceMode() || popEl) return;
  const tag = (document.activeElement && document.activeElement.tagName) || "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
  setSeatPlaceMode(false);
});
