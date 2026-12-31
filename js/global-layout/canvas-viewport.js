import { GL } from "./state.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import {
  handleSeatPlaceCellTap,
  toggleSeatPlaceMode,
  isSeatPlaceMode,
  snapAllSeatsToGrid,
  undoSnapAllSeats,
  syncPlaceToggleButton,
  scheduleSeatPlaceGrid
} from "./seat-place-grid.js";
import { dealerFinderHtml } from "./dealer-finder.js";
import {
  beginSeatMarquee,
  eventPaintToolbarHtml,
  handlePlaceModeWheel,
  isSpacePanHeld,
  syncEventPaintUi,
  wireSeatEventPaintOnce
} from "./seat-event-paint.js";

const CANVAS_ZOOM_MIN = 0.35;
const CANVAS_ZOOM_MAX = 1.85;

function storageKey() {
  return `global_layout_canvas_view_v1_${GL.tournamentId || "na"}`;
}

function clampCanvasZoom(z) {
  return Math.min(CANVAS_ZOOM_MAX, Math.max(CANVAS_ZOOM_MIN, z));
}

function loadCanvasViewFromStorage() {
  try {
    const raw = sessionStorage.getItem(storageKey());
    if (!raw) return;
    const o = JSON.parse(raw);
    GL.canvasPanX = Number(o.x) || 0;
    GL.canvasPanY = Number(o.y) || 0;
    GL.canvasZoom = clampCanvasZoom(Number(o.z) || 1);
  } catch {
    /* ignore */
  }
}

export function saveCanvasViewToStorage() {
  try {
    sessionStorage.setItem(
      storageKey(),
      JSON.stringify({
        x: GL.canvasPanX,
        y: GL.canvasPanY,
        z: GL.canvasZoom
      })
    );
  } catch {
    /* ignore */
  }
}

function getCanvasTransformLayer(canvas) {
  return canvas?.querySelector(".canvas-inner") || canvas;
}

export function applyGlobalLayoutCanvasTransform(canvas) {
  if (!canvas) return;
  const layer = getCanvasTransformLayer(canvas);
  GL.canvasZoom = clampCanvasZoom(GL.canvasZoom || 1);
  layer.style.transform = `translate(${GL.canvasPanX}px, ${GL.canvasPanY}px) scale(${GL.canvasZoom})`;
  layer.style.transformOrigin = "center center";
  // Seat 배치 칸: 축소·이동으로 보이는 영역이 넓어지면 칸도 그만큼 더 깐다
  scheduleSeatPlaceGrid();
  const label = GL.canvasZoomBar?.querySelector("[data-zoom-label]");
  if (label) {
    label.textContent = `${Math.round(GL.canvasZoom * 100)}%`;
  }
}

/** 헤더 `#canvasZoomBar`에 버튼 마크업을 한 번만 채웁니다. */
export function initGlobalLayoutZoomBarDom() {
  const bar = GL.canvasZoomBar || document.getElementById("canvasZoomBar");
  if (!bar) return;
  const needsMarkup =
    !bar.querySelector("[data-zoom-label]") ||
    !bar.querySelector("[data-align-row]") ||
    !bar.querySelector("[data-place-toggle]") ||
    !bar.querySelector("[data-place-snap]") ||
    !bar.querySelector("[data-paint-wrap]") ||
    !bar.querySelector("[data-find-input]") ||
    !bar.querySelector("[data-bulk-delete]") ||
    !bar.querySelector("[data-bulk-card]") ||
    !bar.querySelector("[data-zoom-group]");
  if (needsMarkup) {
    bar.innerHTML = zoomBarHtml();
    delete bar.dataset.zoomButtonsBound;
  }
}

export function zoomBarHtml() {
  return `${dealerFinderHtml()}
      <button type="button" class="layout-canvas-zoom-btn layout-canvas-place-btn" data-place-toggle aria-pressed="false" title="캔버스에 점선 칸을 깔고, 빈 칸을 눌러 그 자리에 Seat 을 만듭니다 (Esc 로 끄기)" hidden>Seat 배치</button>
      <button type="button" class="layout-canvas-zoom-btn layout-canvas-place-btn" data-place-snap title="지금 있는 Seat 을 모두 가장 가까운 칸으로 옮깁니다" hidden>칸에 맞추기</button>
      <button type="button" class="layout-canvas-zoom-btn layout-canvas-place-btn" data-place-unsnap title="칸에 맞추기 전 위치로 되돌립니다" hidden>되돌리기</button>
      ${eventPaintToolbarHtml()}
      <button type="button" class="layout-canvas-zoom-btn layout-canvas-align-btn" data-align-row title="선택 Seat 2개 이상 · 같은 높이(가로 한 줄). ⌘/Ctrl+클릭으로 다중 선택">가로 정렬</button>
      <button type="button" class="layout-canvas-zoom-btn layout-canvas-align-btn" data-align-col title="선택 Seat 2개 이상 · 같은 좌우(세로 한 줄). ⌘/Ctrl+클릭으로 다중 선택">세로 정렬</button>
      <button type="button" class="layout-canvas-zoom-btn layout-canvas-bulk-card" data-bulk-card title="선택한 Seat 의 카드(이벤트)를 한 번에 바꾸기" hidden>카드 변경</button>
      <button type="button" class="layout-canvas-zoom-btn layout-canvas-bulk-del" data-bulk-delete title="선택한 Seat 삭제 (Delete 키) · 앉아 있는 사람은 대기로" hidden>선택 삭제</button>
      <span class="gl-zoom-group" data-zoom-group>
        <button type="button" class="layout-canvas-zoom-btn" data-zoom-out aria-label="축소" title="축소 (−)">−</button>
        <span class="layout-canvas-zoom-label" data-zoom-label>100%</span>
        <button type="button" class="layout-canvas-zoom-btn" data-zoom-in aria-label="확대" title="확대 (+)">+</button>
        <button type="button" class="layout-canvas-zoom-btn layout-canvas-zoom-reset" data-zoom-reset title="화면 맞춤 (0)">맞춤</button>
      </span>
      <button type="button" class="layout-canvas-zoom-btn gl-keys-btn" data-keys-help title="단축키 보기 (?)" aria-label="단축키 보기">?</button>
    `;
}

export function refreshGlobalLayoutAlignButtonState() {
  const bar = GL.canvasZoomBar || document.getElementById("canvasZoomBar");
  if (!bar) return;
  const ok = canManageGlobalLayoutOps() && GL.selectedSeatIds.size >= 2;
  for (const sel of ["[data-align-row]", "[data-align-col]"]) {
    const btn = bar.querySelector(sel);
    if (!btn) continue;
    btn.disabled = !ok;
    btn.setAttribute("aria-disabled", ok ? "false" : "true");
    // 평소엔 숨기고 Seat 을 2개 이상 고르면 나타난다(⌘/Ctrl+클릭)
    btn.hidden = !ok;
  }
  const placeBtn = bar.querySelector("[data-place-toggle]");
  if (placeBtn) placeBtn.hidden = !canManageGlobalLayoutOps();
  const cardBtn = bar.querySelector("[data-bulk-card]");
  if (cardBtn) {
    const n = canManageGlobalLayoutOps() ? GL.selectedSeatIds.size : 0;
    cardBtn.hidden = n < 1;
    const text = `카드 변경 (${n})`;
    if (cardBtn.__srcText !== text) {
      cardBtn.textContent = text;
      cardBtn.__srcText = text;
    }
  }
  const delBtn = bar.querySelector("[data-bulk-delete]");
  if (delBtn) {
    const n = canManageGlobalLayoutOps() ? GL.selectedSeatIds.size : 0;
    delBtn.hidden = n < 1;
    const text = `선택 삭제 (${n})`;
    if (delBtn.__srcText !== text) {
      delBtn.textContent = text;
      delBtn.__srcText = text;
    }
  }
  syncPlaceToggleButton();
  syncEventPaintUi();
}

let layoutPanSession = null;
/** 두 손가락 확대/축소 — 터치 pointerId → 좌표 */
const touchPointers = new Map();
let pinchSession = null;

function touchPinchMetrics() {
  const [a, b] = [...touchPointers.values()];
  return {
    dist: Math.hypot(a.x - b.x, a.y - b.y) || 1,
    midX: (a.x + b.x) / 2,
    midY: (a.y + b.y) / 2
  };
}

/** 두 번째 손가락이 닿으면 진행 중이던 화면 이동·좌석 드래그를 원위치하고 핀치로 전환 */
function beginPinch(canvas) {
  if (layoutPanSession) {
    layoutPanSession.viewport.classList.remove("is-panning");
    layoutPanSession = null;
  }
  const drag = GL.dragState;
  if (drag) {
    for (const [sid, p] of drag.startPositions || []) {
      const b = drag.boxesById?.get(sid);
      if (!b) continue;
      b.style.left = `${p.left}px`;
      b.style.top = `${p.top}px`;
    }
    GL.dragState = null;
  }
  const m = touchPinchMetrics();
  pinchSession = {
    canvas,
    startDist: m.dist,
    startMidX: m.midX,
    startMidY: m.midY,
    startZoom: GL.canvasZoom || 1,
    ox: GL.canvasPanX,
    oy: GL.canvasPanY
  };
}

function onTouchPointerMove(e) {
  if (e.pointerType !== "touch" || !touchPointers.has(e.pointerId)) return;
  touchPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (!pinchSession || touchPointers.size < 2) return;
  const m = touchPinchMetrics();
  GL.canvasZoom = clampCanvasZoom(pinchSession.startZoom * (m.dist / pinchSession.startDist));
  GL.canvasPanX = pinchSession.ox + (m.midX - pinchSession.startMidX);
  GL.canvasPanY = pinchSession.oy + (m.midY - pinchSession.startMidY);
  applyGlobalLayoutCanvasTransform(pinchSession.canvas);
}

function onTouchPointerEnd(e) {
  if (e.pointerType !== "touch" || !touchPointers.delete(e.pointerId)) return;
  if (pinchSession && touchPointers.size < 2) {
    pinchSession = null;
    // 손가락을 뗄 때 생기는 click 이 좌석 배치/선택으로 처리되지 않게
    GL.suppressSeatClickUntil = Date.now() + 350;
    saveCanvasViewToStorage();
  }
}
let globalPanListenersBound = false;
let lastLoadedStorageKey = "";

function endGlobalLayoutPanSession(ev) {
  const s = layoutPanSession;
  if (!s) return;
  if (
    ev &&
    ev.type === "pointerup" &&
    typeof ev.pointerId === "number" &&
    s.pointerId != null &&
    ev.pointerId !== s.pointerId
  ) {
    return;
  }
  if (s.pointerId != null) {
    try {
      s.viewport.releasePointerCapture(s.pointerId);
    } catch {
      /* ignore */
    }
  }
  s.viewport.classList.remove("is-panning");
  layoutPanSession = null;
  saveCanvasViewToStorage();
  // Seat 배치 모드: 드래그 없이 빈 칸을 눌렀으면 그 칸에 Seat 만들기 (스페이스+끌기 이동은 제외)
  if (isSeatPlaceMode() && !s.spacePan && s.startTarget && ev && typeof ev.clientX === "number") {
    const moved = Math.hypot(ev.clientX - s.sx, ev.clientY - s.sy);
    if (moved < 6) handleSeatPlaceCellTap(s.startTarget);
  }
}

function ensureGlobalPanListeners() {
  if (globalPanListenersBound) return;
  globalPanListenersBound = true;

  window.addEventListener(
    "pointermove",
    (e) => {
      const s = layoutPanSession;
      if (!s) return;
      if (s.pointerId != null && e.pointerId !== s.pointerId) return;
      GL.canvasPanX = s.ox + (e.clientX - s.sx);
      GL.canvasPanY = s.oy + (e.clientY - s.sy);
      applyGlobalLayoutCanvasTransform(s.canvas);
    },
    { passive: true }
  );

  window.addEventListener("pointermove", onTouchPointerMove, { passive: true });
  window.addEventListener("pointerup", onTouchPointerEnd);
  window.addEventListener("pointercancel", onTouchPointerEnd);

  window.addEventListener("mouseup", (e) => endGlobalLayoutPanSession(e));
  window.addEventListener("pointerup", (e) => endGlobalLayoutPanSession(e));
  window.addEventListener("touchend", (e) => endGlobalLayoutPanSession(e));
}

function isPanBackgroundTarget(el, viewport, e) {
  if (!el || !el.closest) return false;
  if (el.closest(".layout-canvas-zoom-bar")) return false;
  if (el.closest(".gl-chain-tag")) return false;
  if (el.closest(".seat-box")) {
    if (GL.panelOpen && e && e.shiftKey) return true;
    return false;
  }
  return viewport.contains(el);
}

export function getGlobalLayoutCanvasEl() {
  return GL.app?.querySelector(".pc-canvas") || null;
}

export function wireGlobalLayoutZoomBarOnce() {
  const bar = GL.canvasZoomBar || document.getElementById("canvasZoomBar");
  if (!bar || bar.dataset.zoomButtonsBound === "1") return;
  bar.dataset.zoomButtonsBound = "1";

  bar.querySelector("[data-zoom-out]")?.addEventListener("click", () => {
    GL.canvasZoom = clampCanvasZoom(GL.canvasZoom - 0.12);
    applyGlobalLayoutCanvasTransform(getGlobalLayoutCanvasEl());
    saveCanvasViewToStorage();
  });
  bar.querySelector("[data-zoom-in]")?.addEventListener("click", () => {
    GL.canvasZoom = clampCanvasZoom(GL.canvasZoom + 0.12);
    applyGlobalLayoutCanvasTransform(getGlobalLayoutCanvasEl());
    saveCanvasViewToStorage();
  });
  bar.querySelector("[data-zoom-reset]")?.addEventListener("click", () => {
    GL.canvasPanX = 0;
    GL.canvasPanY = 0;
    GL.canvasZoom = 1;
    applyGlobalLayoutCanvasTransform(getGlobalLayoutCanvasEl());
    saveCanvasViewToStorage();
  });

  bar.querySelector("[data-place-toggle]")?.addEventListener("click", () => {
    if (!canManageGlobalLayoutOps()) return;
    toggleSeatPlaceMode();
  });
  bar.querySelector("[data-place-snap]")?.addEventListener("click", () => {
    void snapAllSeatsToGrid();
  });
  bar.querySelector("[data-place-unsnap]")?.addEventListener("click", () => {
    void undoSnapAllSeats();
  });

  bar.querySelector("[data-bulk-card]")?.addEventListener("click", async () => {
    const { openBulkSeatCardModal } = await import("./bulk-seat-card.js");
    await openBulkSeatCardModal();
  });
  bar.querySelector("[data-bulk-delete]")?.addEventListener("click", async () => {
    const { deleteSelectedSeats } = await import("./bulk-seat-delete.js");
    await deleteSelectedSeats();
  });
  bar.querySelector("[data-align-row]")?.addEventListener("click", async () => {
    if (!canManageGlobalLayoutOps() || GL.selectedSeatIds.size < 2) return;
    const { alignSelectedGlobalSeats } = await import("./firestore-ops.js");
    await alignSelectedGlobalSeats("row");
  });
  bar.querySelector("[data-align-col]")?.addEventListener("click", async () => {
    if (!canManageGlobalLayoutOps() || GL.selectedSeatIds.size < 2) return;
    const { alignSelectedGlobalSeats } = await import("./firestore-ops.js");
    await alignSelectedGlobalSeats("col");
  });

  refreshGlobalLayoutAlignButtonState();
}

export function wireGlobalLayoutCanvasViewport(viewport, canvas) {
  if (!viewport || !canvas) return;
  if (viewport.dataset.glCanvasViewportWired === "1") {
    applyGlobalLayoutCanvasTransform(canvas);
    return;
  }
  viewport.dataset.glCanvasViewportWired = "1";

  const key = storageKey();
  if (key !== lastLoadedStorageKey) {
    lastLoadedStorageKey = key;
    loadCanvasViewFromStorage();
  }

  initGlobalLayoutZoomBarDom();
  ensureGlobalPanListeners();
  wireGlobalLayoutZoomBarOnce();
  wireSeatEventPaintOnce();

  // Seat 배치 모드 — 휠·트랙패드로 화면 이동, ⌘/Ctrl+휠(트랙패드 핀치)로 확대·축소
  let wheelSaveTimer = 0;
  viewport.addEventListener(
    "wheel",
    (e) => {
      handlePlaceModeWheel(e, () => {
        applyGlobalLayoutCanvasTransform(canvas);
        clearTimeout(wheelSaveTimer);
        wheelSaveTimer = setTimeout(saveCanvasViewToStorage, 250);
      });
    },
    { passive: false }
  );

  viewport.addEventListener(
    "pointerdown",
    (e) => {
      if (e.pointerType === "touch") {
        // 새 제스처의 첫 손가락 — 다시 그려진 캔버스 때문에 pointerup 을 못 받은 잔여 기록 정리
        if (e.isPrimary) {
          touchPointers.clear();
          pinchSession = null;
        }
        touchPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (touchPointers.size === 2) {
          beginPinch(canvas);
          // 두 번째 손가락이 좌석 위여도 좌석 드래그(#app pointerdown)로 넘어가지 않게
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        if (touchPointers.size > 2 || pinchSession) {
          e.stopPropagation();
          return;
        }
      }
      if (e.pointerType === "mouse" && e.button !== 0) return;
      // Seat 배치 모드: 끌면 화면 이동 대신 사각형으로 Seat 고르기 / 이벤트 지정 (seat-event-paint.js).
      // 화면 이동은 스페이스바를 누른 채 끌기(또는 휠).
      const spacePan = isSeatPlaceMode() && isSpacePanHeld();
      if (isSeatPlaceMode() && !spacePan) {
        if (beginSeatMarquee(e, viewport)) {
          e.preventDefault();
          e.stopImmediatePropagation();
        }
        return;
      }
      if (spacePan && e.target?.closest?.(".layout-canvas-zoom-bar")) return;
      if (!e.target || (!spacePan && !isPanBackgroundTarget(e.target, viewport, e))) return;
      if (spacePan && e.target.closest?.(".seat-box")) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
      const stealSeatPan =
        GL.panelOpen &&
        e.shiftKey &&
        e.target.closest?.(".seat-box");
      if (stealSeatPan) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
      layoutPanSession = {
        pointer: e.pointerType === "touch" ? "touch" : "mouse",
        viewport,
        canvas,
        sx: e.clientX,
        sy: e.clientY,
        ox: GL.canvasPanX,
        oy: GL.canvasPanY,
        pointerId: e.pointerId,
        startTarget: e.target,
        spacePan
      };
      viewport.classList.add("is-panning");
      try {
        viewport.setPointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
    },
    { capture: true, passive: false }
  );
}
