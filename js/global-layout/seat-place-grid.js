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
import { showToast } from "../shared/toast.js";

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
 * 한 축의 칸 기준선 — 기존 Seat 열(줄) 위치는 그대로 쓰고,
 * 그 사이 빈 공간엔 칸 간격으로 들어갈 만큼 채우고, 바깥쪽은 화면 끝까지 늘린다.
 */
function axisLines(centers, pitch, extent) {
  const lines = [];
  if (!centers.length) {
    for (let p = CELL_INSET; p < extent; p += pitch) lines.push(p);
    return lines;
  }
  let first = centers[0];
  while (first - pitch >= CELL_INSET - 1) first -= pitch;
  for (let p = first; p < centers[0] - 1; p += pitch) lines.push(Math.round(p));
  for (let i = 0; i < centers.length; i += 1) {
    const a = centers[i];
    lines.push(a);
    const b = centers[i + 1];
    if (b === undefined) break;
    const k = Math.floor((b - a) / pitch);
    for (let j = 1; j < k; j += 1) lines.push(Math.round(a + (j * (b - a)) / k));
  }
  const last = centers[centers.length - 1];
  for (let p = last + pitch; p < extent; p += pitch) lines.push(Math.round(p));
  return lines;
}

/**
 * 열 간격 고르게 — 붙어 있는 열(간격 < Seat 너비 × 1.35) 사이는 모두 같은 간격,
 * 통로(그보다 넓은 간격)는 모두 같은 통로 폭으로. 가장 왼쪽 열은 그대로 둔다.
 * → { centers: 고른 위치, pitch: 붙은 열 간격 }
 */
function evenColumns(centers, seatW) {
  if (centers.length < 2) return { centers: [...centers], pitch: seatW + 22 };
  const limit = seatW * 1.35;
  const gaps = centers.slice(1).map((v, i) => v - centers[i]);
  const near = gaps.filter((g) => g < limit);
  const far = gaps.filter((g) => g >= limit);
  const pitch = Math.round(median(near, seatW + 22));
  const aisle = Math.round(median(far, pitch * 1.5));
  const out = [centers[0]];
  gaps.forEach((g) => out.push(out[out.length - 1] + (g < limit ? pitch : aisle)));
  return { centers: out, pitch };
}

/**
 * 칸 기준선 — 지금 놓인 Seat 들의 열·줄에 맞춘다.
 * 열 = Seat x 를 Seat 너비 절반 이내끼리 묶은 위치, 줄 = y 를 높이 절반 이내끼리 묶은 위치.
 * 칸 간격 = 이웃 열(줄) 사이 거리 중 가까운 것들의 중앙값.
 * 그래서 묶음 사이 통로는 유지되고, 새 Seat 은 기존 줄·열에 나란히 놓인다.
 */
function gridGeometry(rects, extentW = 0, extentH = 0) {
  const seatW = Math.round(median(rects.map((r) => r.w), FALLBACK_SEAT_W));
  const seatH = Math.round(median(rects.map((r) => r.h), FALLBACK_SEAT_H));
  const xRaw = clusterCenters(rects.map((r) => r.x), seatW / 2);
  const { centers: xs, pitch: pitchX } = evenColumns(xRaw, seatW);
  const ys = clusterCenters(rects.map((r) => r.y), seatH / 2);
  const gaps = (c, lo, hi) =>
    c.slice(1).map((v, i) => v - c[i]).filter((g) => g >= lo && g < hi);
  const pitchY = Math.round(median(gaps(ys, seatH, seatH * 1.6), seatH + 10));
  const maxRight = Math.max(0, ...rects.map((r) => r.x + r.w));
  const maxBottom = Math.max(0, ...rects.map((r) => r.y + r.h));
  return {
    seatW,
    seatH,
    xRaw,
    xs,
    pitchX,
    pitchY,
    xLines: axisLines(xs, pitchX, Math.max(extentW, maxRight + pitchX * EXTRA_CELLS)),
    yLines: axisLines(ys, pitchY, Math.max(extentH, maxBottom + pitchY * EXTRA_CELLS))
  };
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
  const { seatW, seatH, xLines, yLines } = gridGeometry(rects, inner.clientWidth, inner.clientHeight);
  const cw = seatW + CELL_INSET * 2;
  const ch = seatH + CELL_INSET * 2;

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
  const { xLines, yLines, xRaw, xs } = gridGeometry(rects);
  const nearest = (lines, v) => {
    let best = 0;
    for (let i = 1; i < lines.length; i += 1) if (Math.abs(lines[i] - v) < Math.abs(lines[best] - v)) best = i;
    return best;
  };
  // 열은 "원래 어느 열이었는지"로 찾고 → 간격을 고른 그 열 위치로 보낸다
  const columnOf = (x) => {
    const k = nearest(xRaw, x);
    const idx = xLines.indexOf(xs[k]);
    return idx >= 0 ? idx : nearest(xLines, x);
  };
  const used = new Set();
  const plan = [];
  const order = [...rects].sort((a, b) => a.y - b.y || a.x - b.x);
  for (const r of order) {
    const c0 = columnOf(r.x);
    const r0 = nearest(yLines, r.y);
    let pick = null;
    for (let rad = 0; rad <= 6 && !pick; rad += 1) {
      const cands = [];
      for (let dr = -rad; dr <= rad; dr += 1) {
        for (let dc = -rad; dc <= rad; dc += 1) {
          if (Math.max(Math.abs(dr), Math.abs(dc)) !== rad) continue;
          const rr = r0 + dr;
          const cc = c0 + dc;
          if (rr < 0 || cc < 0 || rr >= yLines.length || cc >= xLines.length || used.has(`${rr},${cc}`)) continue;
          // 같은 열(위아래)을 먼저, 그다음 가까운 순
          cands.push({ rr, cc, score: Math.abs(dc) * 10 + Math.abs(dr) });
        }
      }
      cands.sort((a, b) => a.score - b.score);
      if (cands.length) pick = cands[0];
    }
    if (!pick) pick = { rr: r0, cc: c0 };
    used.add(`${pick.rr},${pick.cc}`);
    plan.push({ id: r.id, x: xLines[pick.cc], y: yLines[pick.rr], fromX: Math.round(r.x), fromY: Math.round(r.y) });
  }
  return plan;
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
