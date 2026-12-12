/**
 * 딜러 찾기 — 상단 막대의 검색칸에 이름(또는 Seat 번호)을 치면
 * 앉아 있는 Seat 로 캔버스를 옮기고 반짝인다. 대기 중이면 대기 줄을 보여 준다.
 * 단축키 "/" 로 바로 칸에 들어간다(keyboard-shortcuts.js).
 */
import { GL } from "./state.js";
import { escapeHtml, isEmptyPerson } from "./utils.js";
import { getCurrentTournamentWaiting, getCurrentTournamentPreShift } from "./waiting.js";
import { setPreShift } from "./pre-shift.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import {
  applyGlobalLayoutCanvasTransform,
  getGlobalLayoutCanvasEl,
  saveCanvasViewToStorage
} from "./canvas-viewport.js";
import { setPanelOpen, renderWaiting } from "./panel-ui.js";
import { showToast } from "../shared/toast.js";

const FLASH_MS = 1000;
const MAX_RESULTS = 8;

export function dealerFinderHtml() {
  return `
      <div class="gl-finder" data-finder>
        <input type="search" class="gl-finder__input" data-find-input placeholder="딜러 찾기" autocomplete="off" enterkeyhint="search" aria-label="딜러 찾기 (단축키 /)" />
        <kbd class="gl-finder__kbd">/</kbd>
        <ul class="gl-finder__list" data-find-list role="listbox" hidden></ul>
      </div>`;
}

function norm(v) {
  return String(v || "").trim().toLowerCase().replace(/\s+/g, "");
}

function seatLabel(s) {
  return String(s?.label ?? s?.no ?? "").trim();
}

function search(q) {
  const nq = norm(q);
  if (!nq) return [];
  const out = [];
  const digits = /^\d+$/.test(nq);
  for (const s of GL.globalSeats || []) {
    const sid = String(s?.seatId || "").trim();
    if (!sid) continue;
    const name = String(s.person || "").trim();
    const occupied = !isEmptyPerson(name);
    const label = seatLabel(s);
    const byName = occupied && norm(name).includes(nq);
    const byLabel = digits && label.replace(/\D/g, "") === nq;
    if (!byName && !byLabel) continue;
    out.push({
      kind: "seat",
      id: sid,
      name: occupied ? name : "빈 Seat",
      where: `SEAT ${label || "-"}`,
      rank: byLabel ? 0 : norm(name).startsWith(nq) ? 1 : 2
    });
  }
  const waiting = getCurrentTournamentWaiting() || [];
  waiting.forEach((w, i) => {
    const name = String(w?.name || "").trim();
    if (!name || !norm(name).includes(nq)) return;
    out.push({
      kind: "wait",
      id: String(w.id || ""),
      name,
      where: w.blockChecked ? "블락" : `대기 ${i + 1}번째`,
      rank: norm(name).startsWith(nq) ? 1 : 2,
      // 근무시간이 아닌데 출근하기로 대기에 들어온 사람 — 근무 전으로 뺀다 (pre-shift.js)
      action: canManageGlobalLayoutOps() && !w.blockChecked ? { label: "근무 전", on: true, row: w } : null
    });
  });
  if (canManageGlobalLayoutOps()) {
    for (const w of getCurrentTournamentPreShift()) {
      const name = String(w?.name || "").trim();
      if (!name || !norm(name).includes(nq)) continue;
      out.push({
        kind: "pre",
        id: String(w.id || ""),
        name,
        where: "근무 전",
        rank: norm(name).startsWith(nq) ? 1 : 2,
        action: { label: "근무시작", on: false, row: w }
      });
    }
  }
  out.sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name, "ko"));
  return out.slice(0, MAX_RESULTS);
}

/* ---------------- 반짝임 ---------------- */

let flashStyle = null;
let flashTimer = 0;

function flash(selector, { times = 2, relative = false } = {}) {
  if (!flashStyle?.isConnected) {
    flashStyle = document.createElement("style");
    flashStyle.dataset.finderFlash = "";
    document.head.appendChild(flashStyle);
  }
  // Seat 박스(또는 대기 줄) 위에 노란 막을 씌워 0.5초씩 깜박 — 박스 자체 스타일(배경 등)은 건드리지 않는다
  flashStyle.textContent =
    (relative ? `${selector}{position:relative}` : "") +
    `${selector.split(",").map((x) => `${x}::after`).join(",")}{content:"";position:absolute;inset:-3px;border-radius:12px;` +
    `background:rgba(255,212,59,.85);box-shadow:0 0 22px 6px rgba(255,212,59,.55);pointer-events:none;z-index:6;` +
    `animation:gl-find-blink .5s ease-in-out ${times} both}`;
  clearTimeout(flashTimer);
  flashTimer = window.setTimeout(() => {
    if (flashStyle) flashStyle.textContent = "";
  }, Math.max(FLASH_MS, times * 500));
} FLASH_MS);
}

/* ---------------- 이동 ---------------- */

/** 화면 스크롤 위치 기억 → 되돌리기 (찾기가 페이지·캔버스 칸을 밀어내지 않게) */
function snapshotScroll(els) {
  const list = [document.scrollingElement, ...els].filter(Boolean);
  const saved = list.map((el) => [el, el.scrollTop, el.scrollLeft]);
  return () => {
    for (const [el, top, left] of saved) {
      if (el.scrollTop !== top) el.scrollTop = top;
      if (el.scrollLeft !== left) el.scrollLeft = left;
    }
  };
}

export function goToSeat(seatId) {
  const sid = String(seatId || "").trim();
  const esc = CSS.escape(sid);
  const canvas = getGlobalLayoutCanvasEl();
  const box = canvas?.querySelector(`.seat-box[data-seat-id="${esc}"]`);
  const vp = box?.closest(".layout-canvas-viewport") || GL.app?.querySelector(".layout-canvas-viewport");
  const restore = snapshotScroll([GL.app, vp, vp?.parentElement]);
  if (box && vp) {
    // 지금 보이는 화면 그대로 깜박 — 화면 밖에 있을 때만 보일 만큼만 옮긴다
    const b = box.getBoundingClientRect();
    const v = vp.getBoundingClientRect();
    const pad = 24;
    let dx = 0;
    let dy = 0;
    if (b.left < v.left + pad) dx = v.left + pad - b.left;
    else if (b.right > v.right - pad) dx = v.right - pad - b.right;
    if (b.top < v.top + pad) dy = v.top + pad - b.top;
    else if (b.bottom > v.bottom - pad) dy = v.bottom - pad - b.bottom;
    if (dx || dy) {
      GL.canvasPanX += dx;
      GL.canvasPanY += dy;
      applyGlobalLayoutCanvasTransform(canvas);
      saveCanvasViewToStorage();
    }
  }
  flash(`.pc-canvas .seat-box[data-seat-id="${esc}"]`);
  restore();
  requestAnimationFrame(restore);
  if (!box) showToast("화면에서 그 Seat 을 찾지 못했어요.");
}

function goToWaiting(wid) {
  const id = String(wid || "");
  const esc = CSS.escape(id);
  // 대기 줄은 캔버스(#app)가 아니라 아래 대기 패널(#pcPanel) 안에 있다 — 문서 전체에서 찾는다
  const findRow = () => document.querySelector(`.wait-panel-row[data-wid="${esc}"]`);
  const row0 = (getCurrentTournamentWaiting() || []).find((w) => String(w?.id || "") === id);
  // 그 사람이 보이는 탭으로 바꾸고, 대기자 검색칸 필터가 가리고 있으면 지운다
  const wantMode = row0?.blockChecked ? "block" : "wait";
  let rerender = false;
  if (GL.waitingViewMode !== wantMode) {
    GL.waitingViewMode = wantMode;
    rerender = true;
  }
  if (String(GL.waitSearchQuery || "").trim()) {
    GL.waitSearchQuery = "";
    const si = document.getElementById("waitSearchInput");
    if (si) si.value = "";
    rerender = true;
  }
  const opening = !GL.panelOpen || document.body.classList.contains("gl-dock-collapsed");
  if (!GL.panelOpen) setPanelOpen(true);
  GL.expandDock?.(); // 폴더블·태블릿 아래 독이 접혀 있으면 펼친다 (ui-events.js)
  if (rerender) renderWaiting(getCurrentTournamentWaiting());
  window.setTimeout(() => {
    const row = findRow();
    if (!row) {
      showToast("대기 목록에서 찾지 못했어요.");
      return;
    }
    // 대기 목록 칸만 스크롤(scrollIntoView 는 바깥 화면까지 움직인다)
    const sc = row.closest(".global-pc-ops-scroll");
    if (sc) {
      const r = row.getBoundingClientRect();
      const c = sc.getBoundingClientRect();
      sc.scrollTop += r.top - c.top - (c.height - r.height) / 2;
    }
    flash(`.wait-panel-row[data-wid="${esc}"]`, { times: 4, relative: true });
  }, opening ? 260 : 30);
}

/* ---------------- 입력 처리 (이벤트 위임 · 상단 막대가 다시 그려져도 동작) ---------------- */

let results = [];
let active = 0;

function listEl(input) {
  return input?.closest("[data-finder]")?.querySelector("[data-find-list]") || null;
}

function renderList(input) {
  const list = listEl(input);
  if (!list) return;
  if (!input.value.trim()) {
    list.hidden = true;
    list.innerHTML = "";
    return;
  }
  list.hidden = false;
  list.innerHTML = results.length
    ? results
        .map(
          (r, i) => `<li role="option" class="gl-finder__item ${i === active ? "is-active" : ""} is-${r.kind}" data-find-idx="${i}">
            <span class="gl-finder__name">${escapeHtml(r.name)}</span>
            <span class="gl-finder__where">${escapeHtml(r.where)}</span>
            ${r.action ? `<button type="button" class="gl-finder__act ${r.action.on ? "" : "is-start"}" data-find-act="${i}">${escapeHtml(r.action.label)}</button>` : ""}
          </li>`
        )
        .join("")
    : `<li class="gl-finder__none">찾는 사람이 없어요</li>`;
}

function runAction(input, idx) {
  const r = results[idx];
  if (!r?.action) return;
  const { on, row } = r.action;
  const list = listEl(input);
  if (list) list.hidden = true;
  if (input) input.value = "";
  results = [];
  input?.blur();
  void setPreShift([row], on);
}

function choose(input, idx) {
  const r = results[idx];
  if (!r) return;
  if (r.kind === "pre") {
    // 근무 전 사람은 캔버스·대기 목록에 없다 — 대기 패널의 "근무 전" 탭을 연다
    GL.waitingViewMode = "preshift";
    if (!GL.panelOpen) setPanelOpen(true);
    renderWaiting(getCurrentTournamentWaiting());
    const list = listEl(input);
    if (list) list.hidden = true;
    input.blur();
    return;
  }
  if (r.kind === "seat") goToSeat(r.id);
  else {
    if (GL.waitingViewMode === "preshift") {
      GL.waitingViewMode = "wait";
      renderWaiting(getCurrentTournamentWaiting());
    }
    goToWaiting(r.id);
  }
  const list = listEl(input);
  if (list) list.hidden = true;
  input.blur();
}

export function focusDealerFinder() {
  const input = document.querySelector("[data-find-input]");
  if (!input || input.offsetParent === null) return false;
  input.focus();
  input.select();
  return true;
}

let bound = false;
export function wireDealerFinderOnce() {
  if (bound) return;
  bound = true;
  document.addEventListener("input", (e) => {
    const input = e.target.closest?.("[data-find-input]");
    if (!input) return;
    results = search(input.value);
    active = 0;
    renderList(input);
  });
  document.addEventListener("keydown", (e) => {
    const input = e.target.closest?.("[data-find-input]");
    if (!input) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!results.length) return;
      active = (active + (e.key === "ArrowDown" ? 1 : -1) + results.length) % results.length;
      renderList(input);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (e.isComposing) return;
      results = search(input.value);
      choose(input, Math.min(active, results.length - 1));
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      input.value = "";
      results = [];
      renderList(input);
      input.blur();
    }
  });
  document.addEventListener("focusin", (e) => {
    const input = e.target.closest?.("[data-find-input]");
    if (input && input.value.trim()) {
      results = search(input.value);
      renderList(input);
    }
  });
  document.addEventListener("pointerdown", (e) => {
    const act = e.target.closest?.("[data-find-act]");
    if (act) {
      e.preventDefault();
      const input = act.closest("[data-finder]")?.querySelector("[data-find-input]");
      runAction(input, Number(act.getAttribute("data-find-act")));
      return;
    }
    const item = e.target.closest?.("[data-find-idx]");
    if (item) {
      e.preventDefault();
      const input = item.closest("[data-finder]")?.querySelector("[data-find-input]");
      choose(input, Number(item.getAttribute("data-find-idx")));
      return;
    }
    if (!e.target.closest?.("[data-finder]")) {
      document.querySelectorAll("[data-find-list]").forEach((l) => {
        l.hidden = true;
      });
    }
  });
}
