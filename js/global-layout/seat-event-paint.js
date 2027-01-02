/**
 * 「Seat 배치」 모드 — 끌어서 여러 Seat 고르기 · 이벤트(카드) 지정하기 (관리자 PC 캔버스)
 *
 * 예전엔 배치 모드에서도 빈 곳을 끌면 화면 전체가 움직였다. 이제 배치 모드에서는
 *  - 빈 곳을 끌면 사각형 안의 Seat 이 선택된다 (Shift/⌘ 로 더하기) → 「카드 변경」「선택 삭제」 그대로 사용
 *  - 상단 「이벤트 지정」에서 이벤트를 고르면, Seat 을 클릭하거나 여러 개를 끌어 감싸는 즉시 그 이벤트로 바뀐다
 *    (「미지정(회색)으로」 도 있음 — 사람이 앉았거나 교대 예약이 있는 Seat 은 빼고)
 *  - 화면 이동은 휠·트랙패드(⌘/Ctrl+휠 = 확대·축소), 또는 스페이스바를 누른 채 끌기
 * 평소 운영 화면(배치 모드 꺼짐)의 동작은 그대로다. (2026-12-31)
 */
import { GL } from "./state.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import { escapeHtml, isEmptyPerson } from "./utils.js";
import { getSeatAddEventOptionsByDate, resolveSeatAddBoxForEvent } from "./seat-add-event-picker.js";
import { getEventBoxPaletteClass } from "./event-box-palette.js";
import { isUnassignedSeat, UNASSIGNED_BOX_ID, UNASSIGNED_EVENT_ID } from "./unassigned-seat.js";
import { showToast } from "../shared/toast.js";

/** tv-theme.css 의 카드 띠 색과 같은 순서 */
const PALETTE_COLORS = ["#5cc8ff", "#ff5c5c", "#ff9e48", "#76d68a", "#c67cff", "#ff76b2", "#ffd058", "#48c4ba", "#ff8a66", "#b2e460"];
const UNASSIGNED_COLOR = "#9aa1ad";
const TAP_SLOP = 6;

/** 지금 칠할 이벤트 — { eventId, boxId, label, color } | null */
let paint = null;
let marquee = null;
let spaceHeld = false;
let applying = false;

export function isSeatPlaceModeOn() {
  return GL.seatPlaceMode === true;
}

export function isEventPaintActive() {
  return !!paint && isSeatPlaceModeOn();
}

export function isSpacePanHeld() {
  return spaceHeld && isSeatPlaceModeOn();
}

function colorForEvent(eventId) {
  if (eventId === UNASSIGNED_EVENT_ID) return UNASSIGNED_COLOR;
  const cls = getEventBoxPaletteClass({ currentEventId: eventId });
  const m = /eb-palette-(\d+)/.exec(cls);
  return PALETTE_COLORS[m ? Number(m[1]) % PALETTE_COLORS.length : 0];
}

function seatById(sid) {
  return (GL.globalSeats || []).find((s) => String(s?.seatId || "").trim() === sid) || null;
}

function seatLabelOf(s) {
  return String(s?.label ?? s?.no ?? "").trim() || "-";
}

/* ---------------- 상단 「이벤트 지정」 버튼 ---------------- */

export function eventPaintToolbarHtml() {
  return `<span class="gl-paint-pick" data-paint-wrap hidden>
        <button type="button" class="layout-canvas-zoom-btn gl-paint-btn" data-paint-toggle aria-haspopup="listbox" aria-expanded="false" title="이벤트를 고른 뒤 Seat 을 클릭하거나 여러 개를 끌어서 지정 (Esc 끄기) · 빈 곳 끌기 = 여러 Seat 선택 · 화면 이동 = 휠 또는 스페이스+끌기"><span class="gl-paint-btn__dot" aria-hidden="true"></span><span data-paint-text>이벤트 지정</span> ▾</button>
        <ul class="gl-paint-list" role="listbox" hidden></ul>
      </span>`;
}

export function syncEventPaintUi() {
  const on = isSeatPlaceModeOn() && canManageGlobalLayoutOps();
  if (!on && paint) paint = null;
  document.body.classList.toggle("gl-event-paint", isEventPaintActive());
  const wrap = document.querySelector("[data-paint-wrap]");
  if (wrap) wrap.hidden = !on;
  const btn = document.querySelector("[data-paint-toggle]");
  if (btn) {
    btn.classList.toggle("is-active", !!paint);
    btn.style.setProperty("--paint-color", paint ? paint.color : UNASSIGNED_COLOR);
    const text = btn.querySelector("[data-paint-text]");
    const want = paint ? `지정: ${paint.label}` : "이벤트 지정";
    if (text && text.textContent !== want) text.textContent = want;
  }
}

function closeList() {
  const list = document.querySelector(".gl-paint-list");
  if (list) list.hidden = true;
  document.querySelector("[data-paint-toggle]")?.setAttribute("aria-expanded", "false");
}

async function openList() {
  const list = document.querySelector(".gl-paint-list");
  const btn = document.querySelector("[data-paint-toggle]");
  if (!list || !btn) return;
  list.innerHTML = `<li><button type="button" disabled>불러오는 중…</button></li>`;
  list.hidden = false;
  btn.setAttribute("aria-expanded", "true");
  // 날짜별로 묶어서 — 오늘(운영일) 묶음에 표시하고 그 자리로 스크롤
  let groups = [];
  try {
    groups = await getSeatAddEventOptionsByDate();
  } catch (err) {
    console.warn("event paint options:", err);
  }
  if (list.hidden) return;
  const row = (id, box, label, sub, color) =>
    `<li><button type="button" role="option" data-paint-pick="${escapeHtml(id)}" data-paint-box="${escapeHtml(box)}" data-paint-label="${escapeHtml(label)}" class="${paint?.eventId === id ? "is-active" : ""}"><span class="gl-paint-btn__dot" style="--paint-color:${color}"></span>${escapeHtml(label)}${sub ? `<small>${escapeHtml(sub)}</small>` : ""}</button></li>`;
  list.innerHTML =
    (groups.length
      ? groups
          .map(
            (g) =>
              `<li class="gl-paint-list__date${g.isToday ? " is-today" : ""}" role="presentation"${g.isToday ? " data-paint-today" : ""}>${escapeHtml(g.label)}${g.isToday ? ` <em>오늘</em>` : ""}</li>` +
              g.items.map((o) => row(o.id, o.boxId || "", o.label, o.title && o.title !== o.label ? o.title : "", colorForEvent(o.id))).join("")
          )
          .join("")
      : `<li><button type="button" disabled>카드가 없습니다 — index「카드 관리」에서 먼저 만들어 주세요</button></li>`) +
    `<li class="gl-paint-list__sep" role="presentation"></li>` +
    row(UNASSIGNED_EVENT_ID, UNASSIGNED_BOX_ID, "미지정(회색)으로", "", UNASSIGNED_COLOR) +
    (paint ? `<li><button type="button" data-paint-off>지정 끄기</button></li>` : "");
  // 지금 고른 이벤트, 없으면 오늘 날짜 머리글이 보이게
  const focus = list.querySelector("button.is-active")?.closest("li") || list.querySelector("[data-paint-today]");
  if (focus) list.scrollTop = Math.max(0, focus.offsetTop - (focus.matches("[data-paint-today]") ? 4 : 40));
}

function onToolbarClick(e) {
  const el = e.target instanceof Element ? e.target : null;
  if (!el) return;
  if (el.closest("[data-paint-toggle]")) {
    const list = document.querySelector(".gl-paint-list");
    if (list && !list.hidden) closeList();
    else void openList();
    return;
  }
  if (el.closest("[data-paint-off]")) {
    setEventPaint(null);
    closeList();
    return;
  }
  const pick = el.closest("[data-paint-pick]");
  if (!pick) return;
  const eventId = String(pick.getAttribute("data-paint-pick") || "").trim();
  const rawBox = String(pick.getAttribute("data-paint-box") || "").trim();
  const boxId = eventId === UNASSIGNED_EVENT_ID ? UNASSIGNED_BOX_ID : resolveSeatAddBoxForEvent(eventId, rawBox) || rawBox;
  if (!boxId) {
    window.alert("이 카드의 Box ID 를 찾지 못했습니다. index「카드 관리」에서 확인해 주세요.");
    return;
  }
  setEventPaint({ eventId, boxId, label: String(pick.getAttribute("data-paint-label") || eventId), color: colorForEvent(eventId) });
  closeList();
  // 먼저 끌어서 골라 둔 Seat 이 있으면 바로 그 이벤트로
  const selected = [...(GL.selectedSeatIds || [])];
  if (selected.length) void applyPaintTo(selected);
}

export function setEventPaint(next) {
  paint = next && isSeatPlaceModeOn() ? next : null;
  syncEventPaintUi();
}

/* ---------------- 이벤트 적용 ---------------- */

async function applyPaintTo(seatIds) {
  if (!paint || applying) return;
  const { eventId, boxId, label } = paint;
  const toUnassigned = eventId === UNASSIGNED_EVENT_ID;
  const seats = [...new Set(seatIds)].map(seatById).filter(Boolean);
  let targets = seats.filter((s) =>
    toUnassigned
      ? !isUnassignedSeat(s)
      : !(String(s.currentEventId || s.mappedEventId || "").trim() === eventId && String(s.boxId || "").trim() === boxId)
  );
  if (!targets.length) {
    seats.forEach((s) => GL.selectedSeatIds.delete(String(s.seatId || "").trim()));
    if (seats.length) showToast(toUnassigned ? "이미 모두 미지정이에요." : `이미 모두 「${label}」 이에요.`);
    const { flushOptimisticGlobalLayoutUi } = await import("./optimistic-seat-mutation.js");
    flushOptimisticGlobalLayoutUi();
    return;
  }
  const seated = targets.filter((s) => !isEmptyPerson(String(s.person || "").trim()));
  const hasIncoming = (s) => !!(String(s.incomingPerson || "").trim() || String(s.incomingPersonUid || "").trim());
  const locked = targets.filter((s) => !isEmptyPerson(String(s.person || "").trim()) || hasIncoming(s));
  if (toUnassigned && locked.length) {
    // 사람이 앉았거나 교대 예약이 있는 Seat 은 미지정으로 못 바꾼다 (알림·출석이 카드에 묶여 있다)
    targets = targets.filter((s) => !locked.includes(s));
    showToast(`사람이 앉아 있거나 교대 예약이 있는 Seat ${locked.length}개는 미지정으로 바꾸지 않았어요.`, { durationMs: 4000 });
    if (!targets.length) return;
  } else if (seated.length) {
    if (!window.confirm(`Seat ${targets.length}개를 「${label}」 이벤트로 바꿀까요?\n앉아 있는 ${seated.length}명은 자리에 그대로 있고, 새 이벤트로 알림이 갑니다.`)) return;
  }
  applying = true;
  try {
    const { bulkMoveSeatsToCard } = await import("./fs-seat-crud.js");
    const res = await bulkMoveSeatsToCard(targets, eventId, boxId);
    // 지정한 Seat 은 선택을 푼다 — 선택 테두리가 새 이벤트 색을 가리지 않게
    seats.forEach((s) => GL.selectedSeatIds.delete(String(s.seatId || "").trim()));
    const failed = res.failed.length;
    if (failed) {
      window.alert(`Seat ${res.done.length}개는 바꿨지만 ${failed}개는 실패했어요. 화면을 새로고침해 확인해 주세요.`);
    } else {
      const labels = targets.map(seatLabelOf);
      showToast(`SEAT ${labels.length > 6 ? `${labels.slice(0, 6).join(", ")} 외 ${labels.length - 6}개` : labels.join(", ")} → ${label}`);
    }
  } catch (err) {
    console.error("event paint:", err);
    window.alert("이벤트 지정에 실패했습니다.");
  } finally {
    applying = false;
    const { flushOptimisticGlobalLayoutUi } = await import("./optimistic-seat-mutation.js");
    flushOptimisticGlobalLayoutUi();
    const { refreshGlobalLayoutAlignButtonState } = await import("./canvas-viewport.js");
    refreshGlobalLayoutAlignButtonState();
  }
}

/* ---------------- 끌어서 고르기 (사각형) ---------------- */

function seatBoxesIn(viewport) {
  return [...viewport.querySelectorAll(".pc-canvas .seat-box[data-seat-id]")];
}

function rectOf(m) {
  return {
    left: Math.min(m.sx, m.x),
    top: Math.min(m.sy, m.y),
    right: Math.max(m.sx, m.x),
    bottom: Math.max(m.sy, m.y)
  };
}

function hitIds(m) {
  const r = rectOf(m);
  return seatBoxesIn(m.viewport)
    .filter((b) => {
      const br = b.getBoundingClientRect();
      return br.left < r.right && br.right > r.left && br.top < r.bottom && br.bottom > r.top;
    })
    .map((b) => String(b.getAttribute("data-seat-id") || "").trim())
    .filter(Boolean);
}

/**
 * 배치 모드 캔버스 pointerdown — canvas-viewport.js 가 부른다. 사각형 고르기를 시작했으면 true.
 * (Seat 위에서 누른 경우: 이벤트 지정 중일 때만 가로챈다 — 아니면 Seat 끌어 옮기기 그대로)
 */
export function beginSeatMarquee(e, viewport) {
  if (!isSeatPlaceModeOn() || !canManageGlobalLayoutOps()) return false;
  const el = e.target instanceof Element ? e.target : null;
  if (!el || el.closest(".layout-canvas-zoom-bar") || el.closest(".gl-chain-tag") || el.closest(".seat-history-btn")) return false;
  const onSeat = el.closest(".seat-box");
  if (onSeat && !paint) return false;
  marquee = {
    viewport,
    pointerId: e.pointerId,
    sx: e.clientX,
    sy: e.clientY,
    x: e.clientX,
    y: e.clientY,
    additive: e.shiftKey || e.metaKey || e.ctrlKey,
    startTarget: el,
    startSeatId: onSeat ? String(onSeat.getAttribute("data-seat-id") || "").trim() : "",
    el: null,
    moved: false
  };
  try {
    viewport.setPointerCapture(e.pointerId);
  } catch {
    /* ignore */
  }
  return true;
}

function onMarqueeMove(e) {
  const m = marquee;
  if (!m || (m.pointerId != null && e.pointerId !== m.pointerId)) return;
  m.x = e.clientX;
  m.y = e.clientY;
  if (!m.moved && Math.hypot(m.x - m.sx, m.y - m.sy) < TAP_SLOP) return;
  m.moved = true;
  if (!m.el) {
    m.el = document.createElement("div");
    m.el.className = `gl-marquee${paint ? " is-paint" : ""}`;
    if (paint) m.el.style.setProperty("--paint-color", paint.color);
    document.body.appendChild(m.el);
  }
  const r = rectOf(m);
  Object.assign(m.el.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.right - r.left}px`, height: `${r.bottom - r.top}px` });
  const hits = new Set(hitIds(m));
  for (const b of seatBoxesIn(m.viewport)) {
    const on = hits.has(String(b.getAttribute("data-seat-id") || "").trim());
    b.classList.toggle("is-marquee-hit", on);
    if (on && paint) b.style.setProperty("--paint-color", paint.color);
  }
}

async function onMarqueeEnd(e) {
  const m = marquee;
  if (!m || (m.pointerId != null && e.pointerId != null && e.pointerId !== m.pointerId)) return;
  marquee = null;
  try {
    m.viewport.releasePointerCapture(m.pointerId);
  } catch {
    /* ignore */
  }
  m.el?.remove();
  for (const b of seatBoxesIn(m.viewport)) b.classList.remove("is-marquee-hit");
  // 손을 뗄 때 생기는 click 이 Seat 선택·편집으로 처리되지 않게
  GL.suppressSeatClickUntil = Date.now() + 350;

  if (!m.moved) {
    if (paint && m.startSeatId) {
      await applyPaintTo([m.startSeatId]);
      return;
    }
    // 빈 칸 클릭 → 새 Seat (회색)
    const { handleSeatPlaceCellTap } = await import("./seat-place-grid.js");
    handleSeatPlaceCellTap(m.startTarget);
    return;
  }
  const ids = hitIds(m);
  if (paint) {
    if (ids.length) await applyPaintTo(ids);
    return;
  }
  if (!m.additive) GL.selectedSeatIds.clear();
  ids.forEach((id) => GL.selectedSeatIds.add(id));
  const { renderSeats } = await import("./panel-ui.js");
  renderSeats(GL.globalSeats);
  const { refreshGlobalLayoutAlignButtonState } = await import("./canvas-viewport.js");
  refreshGlobalLayoutAlignButtonState();
  if (ids.length) showToast(`Seat ${GL.selectedSeatIds.size}개 선택 — 상단 「카드 변경」·「선택 삭제」 또는 「이벤트 지정」`);
}

/* ---------------- 휠·트랙패드 이동 / 스페이스 끌기 ---------------- */

/** 배치 모드 휠 — 처리했으면 true (canvas-viewport.js) */
export function handlePlaceModeWheel(e, apply) {
  if (!isSeatPlaceModeOn()) return false;
  e.preventDefault();
  if (e.ctrlKey || e.metaKey) {
    // 트랙패드 핀치는 ctrlKey + wheel 로 온다
    const z = Number(GL.canvasZoom) || 1;
    GL.canvasZoom = z * Math.exp(-e.deltaY * 0.01);
  } else {
    const k = e.deltaMode === 1 ? 16 : 1;
    GL.canvasPanX -= e.deltaX * k;
    GL.canvasPanY -= e.deltaY * k;
  }
  apply();
  return true;
}

function isTypingTarget(t) {
  const tag = (t && t.tagName) || "";
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || t?.isContentEditable === true;
}

function setSpace(on) {
  spaceHeld = on;
  document.body.classList.toggle("gl-space-pan", on && isSeatPlaceModeOn());
}

let wired = false;
export function wireSeatEventPaintOnce() {
  if (wired) return;
  wired = true;
  document.addEventListener("click", (e) => {
    const el = e.target instanceof Element ? e.target : null;
    if (el?.closest("[data-paint-wrap]")) onToolbarClick(e);
    else closeList();
  });
  window.addEventListener("pointermove", onMarqueeMove, { passive: true });
  window.addEventListener("pointerup", (e) => void onMarqueeEnd(e));
  window.addEventListener("pointercancel", (e) => void onMarqueeEnd(e));
  window.addEventListener(
    "keydown",
    (e) => {
      if (!isSeatPlaceModeOn()) return;
      if (e.code === "Space" && !isTypingTarget(document.activeElement)) {
        e.preventDefault(); // 화면 스크롤·버튼 누름 방지
        if (!spaceHeld) setSpace(true);
        return;
      }
      // Esc — 이벤트 지정부터 끈다 (한 번 더 누르면 배치 모드 끄기)
      if (e.key === "Escape" && paint && !isTypingTarget(document.activeElement)) {
        e.stopImmediatePropagation();
        setEventPaint(null);
        closeList();
      }
    },
    true
  );
  window.addEventListener("keyup", (e) => {
    if (e.code === "Space") setSpace(false);
  });
  window.addEventListener("blur", () => setSpace(false));
  document.addEventListener("gl:seat-place-mode", () => {
    if (!isSeatPlaceModeOn()) {
      paint = null;
      setSpace(false);
      closeList();
    }
    syncEventPaintUi();
  });
}
