/**
 * Seat 배치 칸 (관리자 · PC 캔버스)
 *
 * 「Seat 배치」를 켜면 캔버스 전체에 Seat 크기의 점선 칸이 깔리고, 빈 칸을 누르면 그 자리에
 * 새 Seat 을 만든다(예전엔 새 Seat 이 항상 왼쪽 위 (0,0)에 생겼다).
 * - 칸은 고정 격자(시작점·간격 일정). 「칸에 맞추기」로 기존 Seat 을 모두 칸에 넣고,
 *   Seat 을 끌어 놓으면 가장 가까운 빈 칸에 붙는다(snapDroppedSeatPosition) — 항상 칸에 고정.
 * - Seat 과 겹치는 칸은 비활성.
 * - 칸은 캔버스 레이어(.canvas-inner) 안에 그려서 화면 이동·확대와 함께 움직인다.
 * - 빈 영역 드래그(화면 이동)는 그대로 — 거의 움직이지 않은 클릭일 때만 칸 클릭으로 본다
 *   (canvas-viewport.js 의 이동 세션 끝에서 handleSeatPlaceCellTap 호출).
 */
import { GL } from "./state.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import { escapeHtml } from "./utils.js";
import { layoutIsMobile } from "../layout/layout-main-route-env.js";
import { getDefaultEventBoxForNewSeat } from "./panel-ui.js";
import {
  getSeatAddEventsCache,
  getSeatAddEventOptions,
  resolveSeatAddBoxForEvent,
  setSeatAddSelection,
  formatSeatAddEventLabel
} from "./seat-add-event-picker.js";
import { showToast } from "../shared/toast.js";

/** 칸 안쪽 여백 — Seat 은 칸 왼쪽 위에서 이만큼 들어가 놓인다 */
const CELL_INSET = 5;
const FALLBACK_SEAT_W = 108;
const FALLBACK_SEAT_H = 78;
/** Seat 오른쪽·아래로 몇 칸 더 깔지 */
const EXTRA_CELLS = 4;
/** 격자 시작점과 칸 사이 간격(px, 캔버스 좌표) */
const GRID_ORIGIN = 20;
const GAP_X = 14;
const GAP_Y = 8;

let popEl = null;

export function isSeatPlaceMode() {
  return GL.seatPlaceMode === true;
}

export { syncPlaceToggleButton };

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
  const on = isSeatPlaceMode() && canManageGlobalLayoutOps();
  const snapBtn = document.querySelector("[data-place-snap]");
  if (snapBtn) snapBtn.hidden = !on;
  const undoBtn = document.querySelector("[data-place-unsnap]");
  if (undoBtn) undoBtn.hidden = !(on && hasSnapBackup());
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
    id: String(box.getAttribute("data-seat-id") || "").trim(),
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

/** 정렬된 값들을 tol 이내로 이어지는 묶음으로 나눠 각 묶음의 중앙값 */
function clusterCenters(values, tol) {
  const v = [...values].sort((p, q) => p - q);
  const out = [];
  let group = [];
  for (const n of v) {
    if (group.length && n - group[group.length - 1] > tol) {
      out.push(Math.round(median(group, group[0])));
      group = [];
    }
    group.push(n);
  }
  if (group.length) out.push(Math.round(median(group, group[0])));
  return out;
}

/**
 * 고정 격자 — 칸 크기는 Seat 크기(4px 단위로 올림) + 간격, 시작점은 항상 (GRID_ORIGIN, GRID_ORIGIN).
 * Seat 위치와 상관없이 늘 같은 칸이라, 한 번 칸에 맞춘 Seat 은 계속 칸에 고정된다.
 */
function gridGeometry(rects, extentW = 0, extentH = 0) {
  // 4px 단위로 올림 — Seat 크기가 1~2px 흔들려도 칸이 바뀌지 않게
  const seatW = Math.ceil(median(rects.map((r) => r.w), FALLBACK_SEAT_W) / 4) * 4;
  const seatH = Math.ceil(median(rects.map((r) => r.h), FALLBACK_SEAT_H) / 4) * 4;
  const pitchX = seatW + GAP_X;
  const pitchY = seatH + GAP_Y;
  const maxRight = Math.max(0, ...rects.map((r) => r.x + r.w));
  const maxBottom = Math.max(0, ...rects.map((r) => r.y + r.h));
  const cols = Math.ceil((Math.max(extentW, maxRight + pitchX * EXTRA_CELLS) - GRID_ORIGIN) / pitchX);
  const rows = Math.ceil((Math.max(extentH, maxBottom + pitchY * EXTRA_CELLS) - GRID_ORIGIN) / pitchY);
  const xLines = Array.from({ length: Math.max(1, cols) }, (_, i) => GRID_ORIGIN + i * pitchX);
  const yLines = Array.from({ length: Math.max(1, rows) }, (_, i) => GRID_ORIGIN + i * pitchY);
  return { seatW, seatH, pitchX, pitchY, xLines, yLines };
}

/**
 * 기존 Seat 열(줄) → 격자 열(줄) 번호. 붙어 있던 열은 바로 옆 칸, 통로였던 간격은
 * 빈 칸으로(최소 1칸) 바꿔서 원래 배치 모양(묶음·통로)을 지킨다.
 * → Map(원래 열 중심값 → 격자 번호)
 */
function axisIndexMap(values, seatSize, pitch) {
  const centers = clusterCenters(values, seatSize / 2);
  const map = new Map();
  if (!centers.length) return { centers, map };
  let idx = Math.max(0, Math.round((centers[0] - GRID_ORIGIN) / pitch));
  map.set(centers[0], idx);
  for (let i = 1; i < centers.length; i += 1) {
    const gap = centers[i] - centers[i - 1];
    idx += gap < seatSize * 1.35 ? 1 : Math.max(2, Math.round(gap / pitch));
    map.set(centers[i], idx);
  }
  return { centers, map };
}

function overlaps(a, b) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/** 지금 화면(뷰포트)에 보이는 영역의 오른쪽·아래 끝 — 캔버스 좌표(확대 비율·이동 반영) */
function visibleExtent(inner) {
  const vp = inner.closest(".layout-canvas-viewport") || inner.parentElement;
  if (!vp) return { w: 0, h: 0 };
  const zoom = Math.max(0.1, Number(GL.canvasZoom) || 1);
  const ir = inner.getBoundingClientRect();
  const vr = vp.getBoundingClientRect();
  return {
    w: Math.ceil((vr.right - ir.left) / zoom) + 400,
    h: Math.ceil((vr.bottom - ir.top) / zoom) + 300
  };
}

let gridRaf = 0;
/** 확대·축소·이동 때 — 다음 프레임에 한 번만 다시 계산 */
export function scheduleSeatPlaceGrid() {
  if (!isSeatPlaceMode() || gridRaf) return;
  gridRaf = requestAnimationFrame(() => {
    gridRaf = 0;
    renderSeatPlaceGrid();
  });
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
  // 축소하면 화면에 보이는 영역이 캔버스 원래 크기보다 넓어진다 — 보이는 영역 끝까지(+여유) 칸을 깐다
  const { w: visW, h: visH } = visibleExtent(inner);
  const { seatW, seatH, xLines, yLines } = gridGeometry(
    rects,
    Math.max(inner.clientWidth, visW),
    Math.max(inner.clientHeight, visH)
  );
  const cw = seatW + CELL_INSET * 2;
  const ch = seatH + CELL_INSET * 2;
  // 칸·Seat 이 그대로면 다시 그리지 않는다(확대·이동 중 매 프레임 호출돼도 가볍게)
  const sig = `${xLines.length}x${yLines.length}|${seatW}x${seatH}|${rects.map((r) => `${r.x},${r.y},${r.w},${r.h}`).join(";")}`;
  if (layer.dataset.sig === sig) return;
  layer.dataset.sig = sig;

  const parts = [];
  for (const sy of yLines) {
    for (const sx of xLines) {
      // 새 Seat 이 놓일 자리(보통 Seat 크기)가 기존 Seat 과 겹치면 못 쓰는 칸
      const taken = rects.some((r) => overlaps({ x: sx, y: sy, w: seatW, h: seatH }, r));
      parts.push(
        `<div class="gl-place-cell${taken ? " is-taken" : ""}" style="left:${sx - CELL_INSET}px;top:${sy - CELL_INSET}px;width:${cw}px;height:${ch}px"` +
          (taken ? "" : ` data-place-x="${sx}" data-place-y="${sy}"`) +
          `></div>`
      );
    }
  }
  layer.style.width = `${(xLines[xLines.length - 1] || 0) + cw}px`;
  layer.style.height = `${(yLines[yLines.length - 1] || 0) + ch}px`;
  layer.innerHTML = parts.join("");
}

/* ---------------- 기존 Seat 전부 칸에 맞추기 ---------------- */

/** 맞추기 직전 위치 — 이번 화면에서 한 번 되돌릴 수 있게 */
let snapBackup = null;

export function hasSnapBackup() {
  return Array.isArray(snapBackup) && snapBackup.length > 0;
}

/**
 * 모든 Seat 을 가장 가까운 칸으로 옮긴 위치 계산 (저장 X).
 * 위에서부터·왼쪽부터 차례로 놓고, 칸이 이미 찼으면 가까운 빈 칸(같은 열 우선)으로.
 * → [{ id, x, y, fromX, fromY }]
 */
function computeSnapPlan(rects) {
  const { seatW, seatH, pitchX, pitchY, xLines, yLines } = gridGeometry(rects);
  const xs = axisIndexMap(rects.map((r) => r.x), seatW, pitchX);
  const ys = axisIndexMap(rects.map((r) => r.y), seatH, pitchY);
  const nearestCenter = (centers, v) =>
    centers.reduce((best, c) => (Math.abs(c - v) < Math.abs(best - v) ? c : best), centers[0]);
  const used = new Set();
  const plan = [];
  const order = [...rects].sort((a, b) => a.y - b.y || a.x - b.x);
  for (const r of order) {
    const c0 = xs.map.get(nearestCenter(xs.centers, r.x)) ?? 0;
    const r0 = ys.map.get(nearestCenter(ys.centers, r.y)) ?? 0;
    const pick = nearestFreeCell(r0, c0, used) || { rr: r0, cc: c0 };
    used.add(`${pick.rr},${pick.cc}`);
    plan.push({
      id: r.id,
      x: xLines[pick.cc] ?? GRID_ORIGIN + pick.cc * pitchX,
      y: yLines[pick.rr] ?? GRID_ORIGIN + pick.rr * pitchY,
      fromX: Math.round(r.x),
      fromY: Math.round(r.y)
    });
  }
  return plan;
}

/** (r0, c0) 에서 가장 가까운 빈 칸 — 같은 열(위아래)을 먼저 */
function nearestFreeCell(r0, c0, used, maxRad = 8) {
  for (let rad = 0; rad <= maxRad; rad += 1) {
    const cands = [];
    for (let dr = -rad; dr <= rad; dr += 1) {
      for (let dc = -rad; dc <= rad; dc += 1) {
        if (Math.max(Math.abs(dr), Math.abs(dc)) !== rad) continue;
        const rr = r0 + dr;
        const cc = c0 + dc;
        if (rr < 0 || cc < 0 || used.has(`${rr},${cc}`)) continue;
        cands.push({ rr, cc, score: Math.abs(dc) * 10 + Math.abs(dr) });
      }
    }
    if (cands.length) return cands.sort((a, b) => a.score - b.score)[0];
  }
  return null;
}

/**
 * Seat 을 끌어 놓았을 때 — 놓은 위치에서 가장 가까운 빈 칸 위치. (excludeIds = 함께 옮기는 Seat)
 * 칸에 고정해 두기 위해 ui-events.js 드롭 처리에서 저장 전에 부른다.
 * → { x, y } (캔버스가 없으면 그대로)
 */
export function snapDroppedSeatPosition(left, top, excludeIds = [], claimed = new Set()) {
  const inner = getInner();
  if (!inner) return { x: left, y: top };
  const all = seatRects(inner);
  const { pitchX, pitchY } = gridGeometry(all);
  const skip = new Set(excludeIds.map(String));
  const used = new Set(claimed);
  for (const r of all) {
    if (skip.has(r.id)) continue;
    const cc = Math.round((r.x - GRID_ORIGIN) / pitchX);
    const rr = Math.round((r.y - GRID_ORIGIN) / pitchY);
    used.add(`${rr},${cc}`);
  }
  const c0 = Math.max(0, Math.round((left - GRID_ORIGIN) / pitchX));
  const r0 = Math.max(0, Math.round((top - GRID_ORIGIN) / pitchY));
  const pick = nearestFreeCell(r0, c0, used) || { rr: r0, cc: c0 };
  claimed.add(`${pick.rr},${pick.cc}`);
  return { x: GRID_ORIGIN + pick.cc * pitchX, y: GRID_ORIGIN + pick.rr * pitchY };
}

async function applyPositions(moves) {
  const { saveSeatPosition } = await import("./firestore-ops.js");
  const { renderSeats } = await import("./panel-ui.js");
  for (const m of moves) {
    const s = (GL.globalSeats || []).find((x) => String(x?.seatId || "").trim() === m.id);
    if (s) {
      s.x = m.x;
      s.y = m.y;
    }
  }
  renderSeats(GL.globalSeats);
  const results = await Promise.allSettled(moves.map((m) => saveSeatPosition(m.id, m.x, m.y)));
  const failed = results.filter((r) => r.status === "rejected").length;
  if (failed) {
    console.error("seat snap save failed:", results.filter((r) => r.status === "rejected"));
    alert(`${failed}개 Seat 위치 저장에 실패했습니다. 화면을 새로고침해 확인해 주세요.`);
  }
  renderSeats(GL.globalSeats);
  return moves.length - failed;
}

export async function snapAllSeatsToGrid() {
  if (!canManageGlobalLayoutOps()) return;
  const inner = getInner();
  if (!inner) return;
  const rects = seatRects(inner).filter((r) => r.id);
  if (!rects.length) return;
  const plan = computeSnapPlan(rects).filter((m) => m.x !== m.fromX || m.y !== m.fromY);
  if (!plan.length) {
    showToast("이미 모든 Seat 이 칸에 맞춰져 있습니다.");
    return;
  }
  if (!confirm(`Seat ${plan.length}개의 위치를 가장 가까운 칸으로 옮깁니다.\n(이 화면에서 「되돌리기」로 한 번 되돌릴 수 있습니다)`)) return;
  snapBackup = plan.map((m) => ({ id: m.id, x: m.fromX, y: m.fromY }));
  const ok = await applyPositions(plan.map((m) => ({ id: m.id, x: m.x, y: m.y })));
  showToast(`Seat ${ok}개를 칸에 맞췄습니다.`);
  syncPlaceToggleButton();
}

export async function undoSnapAllSeats() {
  if (!canManageGlobalLayoutOps() || !hasSnapBackup()) return;
  if (!confirm("칸에 맞추기 전 위치로 되돌립니다.")) return;
  const backup = snapBackup;
  snapBackup = null;
  const ok = await applyPositions(backup);
  showToast(`Seat ${ok}개를 원래 위치로 되돌렸습니다.`);
  syncPlaceToggleButton();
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
    <div class="gl-place-pop__row">
      <span class="gl-place-pop__tag">SEAT</span>
      <input class="gl-place-pop__label" aria-label="SEAT" type="text" name="label" value="${escapeHtml(typed || nextSeatLabel())}" autocomplete="off" maxlength="20" />
      <div class="gl-place-pop__pick">
        <button type="button" class="gl-place-pop__trigger" data-place-card aria-haspopup="listbox" aria-expanded="false" title="카드 ID">
          <span data-place-card-text>${escapeHtml(formatSeatAddEventLabel(eb.eventId) || "카드 선택")}</span><span aria-hidden="true">▾</span>
        </button>
        <ul class="gl-place-pop__list global-seat-edit-modal__select-list" role="listbox" hidden></ul>
      </div>
      <input class="gl-place-pop__box" type="text" name="box" value="${escapeHtml(eb.boxId || "")}" placeholder="Box" autocomplete="off" aria-label="Box ID" title="Box ID" />
    </div>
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

  // 카드 ID 고르기 — 패널 Seat 추가와 같은 목록, 고르면 Box 자동 채움
  let pickedEventId = eb.eventId;
  const boxEl = popEl.querySelector("input[name=box]");
  const trig = popEl.querySelector("[data-place-card]");
  const trigText = popEl.querySelector("[data-place-card-text]");
  const listEl = popEl.querySelector(".gl-place-pop__list");
  const closeList = () => {
    listEl.hidden = true;
    trig.setAttribute("aria-expanded", "false");
  };
  const fillList = (opts) => {
    listEl.innerHTML = opts.length
      ? opts
          .map(
            (o) =>
              `<li role="option" data-event-id="${escapeHtml(o.id)}" data-event-box="${escapeHtml(o.boxId)}" class="${o.id === pickedEventId ? "is-active" : ""}">${escapeHtml(o.label)}${
                o.title && o.title !== o.label && o.title !== o.id ? `<span class="global-seat-edit-modal__opt-sub">${escapeHtml(o.title)}</span>` : ""
              }</li>`
          )
          .join("")
      : `<li class="global-seat-edit-modal__select-empty" role="presentation">카드 없음</li>`;
  };
  trig.addEventListener("click", async () => {
    if (!listEl.hidden) return closeList();
    listEl.innerHTML = `<li class="global-seat-edit-modal__select-empty" role="presentation">불러오는 중…</li>`;
    listEl.hidden = false;
    trig.setAttribute("aria-expanded", "true");
    // 화면 아래쪽이 모자라면 위로 펼친다
    const tr = trig.getBoundingClientRect();
    const up = window.innerHeight - tr.bottom < 240 && tr.top > window.innerHeight - tr.bottom;
    listEl.style.top = up ? "auto" : "";
    listEl.style.bottom = up ? "calc(100% + 6px)" : "";
    const opts = await getSeatAddEventOptions();
    if (!popEl || listEl.hidden) return;
    fillList(opts);
    listEl.querySelector("li.is-active")?.scrollIntoView({ block: "nearest" });
  });
  listEl.addEventListener("click", (e) => {
    const li = e.target?.closest?.("li[data-event-id]");
    if (!li) return;
    pickedEventId = String(li.dataset.eventId || "").trim();
    trigText.textContent = formatSeatAddEventLabel(pickedEventId);
    const box = resolveSeatAddBoxForEvent(pickedEventId, String(li.dataset.eventBox || "").trim());
    if (box && boxEl) boxEl.value = box;
    closeList();
    input?.focus();
  });

  popEl.querySelector("[data-place-cancel]")?.addEventListener("click", closePlacePopover);
  popEl.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      if (!listEl.hidden) closeList();
      else closePlacePopover();
    }
  });
  popEl.addEventListener("submit", async (e) => {
    e.preventDefault();
    const label = String(input?.value || "").trim();
    if (!label) {
      input?.focus();
      return;
    }
    const fb = currentEventBox();
    const eventId = pickedEventId || fb.eventId;
    const boxId = String(boxEl?.value || "").trim() || fb.boxId;
    // 다음 생성 때도 같은 카드가 기본값이 되게 패널 Seat 추가 줄에도 반영
    if (eventId !== fb.eventId || boxId !== fb.boxId) setSeatAddSelection(eventId, boxId);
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
