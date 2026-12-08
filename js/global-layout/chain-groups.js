/**
 * 밀어내기 교대 체인 표시 (배치도 캔버스, 관리자 화면) — 체인이 10개를 넘어도 구별되게
 *
 * - 묶음선·연결선은 그리지 않는다. 각 Seat 오른쪽 아래에 태그: 시작 「A▶」, 중간 「A2」, 마지막 「A끝」.
 *   체인은 글자로 구별하고 색은 보조(8색 반복).
 * - 캔버스 바로 위 체인 목록(A 3석, B 4석 …) — 누르면 그 체인만 또렷하게(나머지 흐리게) + 순서 화살표.
 *   태그에 마우스를 올려도 잠깐 같은 모습. 「전체 보기」·Esc 로 해제.
 * - 시작 태그(▶)를 누르면 설정 창(ui-events.js 의 .gl-chain-head 처리).
 *
 * .canvas-inner 맨 앞에 레이어 하나를 두고 그 안에 그린다. Seat DOM 동기화는 .seat-box 만 건드리므로
 * 레이어는 유지되고, 전체 다시 그리기 뒤엔 renderSeats 가 다시 부른다.
 */
import { GL } from "./state.js";
import { ensureCanvasLegendBar } from "./canvas-legend-bar.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import { escapeHtml } from "./utils.js";
import { chainLetters, getBlockedSeatIds, getRotationConfig, setChainBlocked } from "./rotation-chain.js";
import { showToast } from "../shared/toast.js";
import { isEmptyPerson } from "./utils.js";

/** 체인 색 — 글자(A, B…)가 주 구별, 색은 보조(8색 반복) */
const CHAIN_COLORS = ["#9775fa", "#ffa94d", "#38d9a9", "#f783ac", "#74c0fc", "#ffd43b", "#a9e34b", "#e599f7"];
const OFF_COLOR = "#8a93a6";

/** 목록에서 고정한 체인 / 태그에 마우스를 올려 잠깐 보는 체인 */
let pinnedChainId = "";
let hoverChainId = "";
let rafId = 0;

function findBox(inner, seatId) {
  for (const box of inner.querySelectorAll(".seat-box[data-seat-id]")) {
    if (box.getAttribute("data-seat-id") === seatId) return box;
  }
  return null;
}

function cssEscape(v) {
  return window.CSS?.escape ? window.CSS.escape(v) : String(v).replace(/["\\]/g, "\\$&");
}

/** 두 Seat 사이 화살표 — 가운데끼리 잇되 각 Seat 테두리 바깥에서 시작·끝 */
function edgePoint(r, toward, gap) {
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  const dx = toward.x - cx;
  const dy = toward.y - cy;
  if (!dx && !dy) return { x: cx, y: cy };
  const tx = dx ? (r.w / 2 + gap) / Math.abs(dx) : Infinity;
  const ty = dy ? (r.h / 2 + gap) / Math.abs(dy) : Infinity;
  const t = Math.min(tx, ty);
  return { x: cx + dx * t, y: cy + dy * t };
}

function buildArrowsSvg(rects, color) {
  if (rects.length < 2) return "";
  const minX = Math.min(...rects.map((r) => r.x)) - 20;
  const minY = Math.min(...rects.map((r) => r.y)) - 20;
  const maxX = Math.max(...rects.map((r) => r.x + r.w)) + 20;
  const maxY = Math.max(...rects.map((r) => r.y + r.h)) + 20;
  const lines = [];
  for (let i = 0; i < rects.length - 1; i += 1) {
    const a = rects[i];
    const b = rects[i + 1];
    const ca = { x: a.x + a.w / 2, y: a.y + a.h / 2 };
    const cb = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
    const p1 = edgePoint(a, cb, 3);
    const p2 = edgePoint(b, ca, 9);
    lines.push(
      `<line x1="${p1.x - minX}" y1="${p1.y - minY}" x2="${p2.x - minX}" y2="${p2.y - minY}" stroke="${color}" stroke-width="3" stroke-linecap="round" marker-end="url(#glChainArrow)"/>`
    );
  }
  return `
    <svg class="gl-chain-arrows" style="left:${minX}px;top:${minY}px" width="${maxX - minX}" height="${maxY - minY}" aria-hidden="true">
      <defs><marker id="glChainArrow" markerWidth="8" markerHeight="8" refX="5" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 z" fill="${color}"/></marker></defs>
      ${lines.join("")}
    </svg>`;
}

function readChains(inner) {
  const cfg = getRotationConfig();
  const letters = chainLetters(cfg.chains);
  const order = Object.keys(letters).sort((a, b) => String(letters[a]).localeCompare(String(letters[b]), undefined, { numeric: true }));
  return order
    .map((chainId, idx) => {
      const ch = cfg.chains[chainId] || {};
      const ids = (Array.isArray(ch.seatIds) ? ch.seatIds : []).map(String);
      const rects = ids
        .map((sid) => {
          const box = findBox(inner, sid);
          if (!box) return null;
          const x = Number.parseFloat(box.style.left || "0") || 0;
          const y = Number.parseFloat(box.style.top || "0") || 0;
          return { sid, x, y, w: box.offsetWidth, h: box.offsetHeight };
        })
        .filter(Boolean);
      const blocked = ch.blocked === true;
      const off = blocked || cfg.enabled !== true || ch.enabled === false;
      return {
        chainId,
        blocked,
        name: String(ch.name || ""),
        letter: letters[chainId] || "?",
        ids,
        rects,
        off,
        color: off ? OFF_COLOR : CHAIN_COLORS[idx % CHAIN_COLORS.length]
      };
    })
    .filter((c) => c.ids.length);
}

/** 캔버스 바로 위 체인 목록 — 눌러서 한 체인만 또렷하게 (캔버스 위에 띄우면 첫 줄 Seat 을 가린다) */
function renderLegend(viewport, chains, focusId) {
  const host = ensureCanvasLegendBar(viewport);
  if (!host) return;
  let legend = host.querySelector(":scope > .gl-chain-legend");
  if (!chains.length) {
    legend?.remove();
    return;
  }
  if (!legend) {
    legend = document.createElement("div");
    legend.className = "gl-chain-legend";
    legend.setAttribute("role", "toolbar");
    legend.setAttribute("aria-label", "로테이션 체인");
    legend.addEventListener("click", onLegendClick);
  }
  if (host.firstElementChild !== legend) host.insertBefore(legend, host.firstElementChild);
  const chips = chains
    .map(
      (c) =>
        `<button type="button" class="gl-chain-chip ${focusId === c.chainId ? "is-on" : ""} ${focusId && focusId !== c.chainId ? "is-faded" : ""} ${c.off ? "is-off" : ""}" data-chain-focus="${escapeHtml(c.chainId)}" style="--c:${c.color}" title="${escapeHtml(`${c.name || "체인"} ${c.letter} · ${c.ids.length}석${c.blocked ? " · BLOCK(사용 안 함)" : c.off ? " · 꺼짐" : ""} — 눌러서 이 체인만 보기 · 블락`)}"><i>${escapeHtml(c.letter)}</i>${c.ids.length}석${c.blocked ? " BLOCK" : c.off ? " 꺼짐" : ""}</button>`
    )
    .join("");
  const fc = focusId ? chains.find((c) => c.chainId === focusId) : null;
  const blockBtn = fc
    ? `<button type="button" class="gl-chain-chip gl-chain-chip--block ${fc.blocked ? "is-blocked" : ""}" data-chain-block="${escapeHtml(fc.chainId)}" title="${fc.blocked ? "다시 체인으로 사용" : "지금 안 쓰는 테이블 — 교대 추천·밀어내기에서 뺀다"}">${fc.blocked ? `${escapeHtml(fc.letter)} 블락 해제` : `${escapeHtml(fc.letter)} 블락`}</button>`
    : "";
  const all = focusId ? `${blockBtn}<button type="button" class="gl-chain-chip gl-chain-chip--all" data-chain-focus="">전체 보기</button>` : "";
  const html = chips + all;
  if (legend.innerHTML !== html) legend.innerHTML = html;
}

/** 체인 블락 켜기/끄기 — 앉아 있는 사람은 그대로 둔다(비우기는 관리자가) */
export async function toggleChainBlock(chainId) {
  const ch = getRotationConfig().chains?.[chainId];
  if (!ch) return;
  const on = ch.blocked !== true;
  const letter = chainLetters(getRotationConfig().chains)[chainId] || "";
  try {
    await setChainBlocked(chainId, on);
    if (on) {
      const ids = new Set((ch.seatIds || []).map(String));
      const seated = (GL.globalSeats || []).filter(
        (s) => ids.has(String(s?.seatId || "")) && !isEmptyPerson(String(s?.person || "").trim())
      ).length;
      showToast(`체인 ${letter} 블락 — 교대 추천·밀어내기에서 빠집니다.${seated ? ` (앉아 있는 ${seated}명은 그대로)` : ""}`);
    } else {
      showToast(`체인 ${letter} 블락을 풀었습니다.`);
    }
  } catch (err) {
    console.error("chain block:", err);
    showToast("저장에 실패했습니다.", { tone: "warn" });
  }
  renderChainGroups();
}

function onLegendClick(e) {
  const blk = e.target.closest?.("[data-chain-block]");
  if (blk) {
    e.preventDefault();
    e.stopPropagation();
    void toggleChainBlock(String(blk.getAttribute("data-chain-block") || ""));
    return;
  }
  const btn = e.target.closest?.("[data-chain-focus]");
  if (!btn) return;
  e.preventDefault();
  e.stopPropagation();
  const id = String(btn.getAttribute("data-chain-focus") || "");
  setPinnedChain(id && id !== pinnedChainId ? id : "");
}

function setPinnedChain(id) {
  pinnedChainId = id || "";
  hoverChainId = "";
  renderChainGroups();
}

/** 블락된 Seat(체인·단독) — 흐리게 + 점선. Seat 클래스는 동기화 때 덮이므로 data-seat-id 선택자 스타일로 */
function renderBlockedSeatStyle(inner) {
  const ids = canManageGlobalLayoutOps() ? [...getBlockedSeatIds()] : [];
  let style = inner.querySelector(":scope > style[data-blocked-seats]");
  if (!ids.length) {
    style?.remove();
    return;
  }
  const sel = ids.map((sid) => `[data-seat-id="${cssEscape(sid)}"]`).join(",");
  const css = `.canvas-inner > .seat-box:is(${sel}){opacity:.38;filter:grayscale(.7);outline:2px dashed rgba(170,180,200,.55);outline-offset:2px}`;
  if (!style) {
    style = document.createElement("style");
    style.setAttribute("data-blocked-seats", "");
    inner.appendChild(style);
  }
  if (style.textContent !== css) style.textContent = css;
}

export function renderChainGroups() {
  const inner = GL.app?.querySelector(".pc-canvas .canvas-inner");
  const viewport = GL.app?.querySelector(".layout-canvas-viewport");
  if (!inner) return;
  renderBlockedSeatStyle(inner);
  let layer = inner.querySelector(":scope > .gl-chain-layer");
  const chains = canManageGlobalLayoutOps() ? readChains(inner) : [];
  if (!chains.length) {
    layer?.remove();
    viewport?.parentElement?.querySelector(":scope > .gl-canvas-legends > .gl-chain-legend")?.remove();
    inner.classList.remove("gl-chain-focusing");
    afterRender();
    return;
  }
  if (!layer) {
    layer = document.createElement("div");
    layer.className = "gl-chain-layer";
    inner.insertBefore(layer, inner.firstChild);
    wireLayerHover(layer);
  } else if (inner.firstChild !== layer) {
    inner.insertBefore(layer, inner.firstChild);
  }

  if (pinnedChainId && !chains.some((c) => c.chainId === pinnedChainId)) pinnedChainId = "";
  if (hoverChainId && !chains.some((c) => c.chainId === hoverChainId)) hoverChainId = "";
  const focusId = hoverChainId || pinnedChainId;
  const focus = chains.find((c) => c.chainId === focusId) || null;

  const parts = [];
  for (const c of chains) {
    c.ids.forEach((sid, i) => {
      const r = c.rects.find((x) => x.sid === sid);
      if (!r) return;
      const isHead = i === 0;
      const isLast = i === c.ids.length - 1 && c.ids.length > 1;
      const label = isHead ? (c.blocked ? `${c.letter} BLOCK` : `${c.letter}▶`) : isLast ? `${c.letter}끝` : `${c.letter}${i + 1}`;
      const title = isHead
        ? `${c.name || "체인"} ${c.letter} — 첫 테이블 (눌러서 설정)${c.off ? " · 꺼짐" : ""}`
        : isLast
          ? `${c.letter} 마지막 — 여기서 밀리면 휴식 (눌러서 이 체인만 보기)`
          : `${c.letter} ${i + 1}번째 (눌러서 이 체인만 보기)`;
      const cls = `gl-chain-tag ${isHead ? "is-head gl-chain-head" : ""} ${isLast ? "is-last" : ""} ${c.off ? "is-off" : ""} ${c.blocked ? "is-blocked" : ""}`;
      const pos = `left:${r.x + r.w - 6}px;top:${r.y + r.h - 6}px;--c:${c.color}`;
      const data = `data-chain-tag="${escapeHtml(c.chainId)}"${isHead ? ` data-chain-open="${escapeHtml(c.chainId)}"` : ""}`;
      parts.push(`<button type="button" class="${cls}" ${data} style="${pos}" title="${escapeHtml(title)}">${escapeHtml(label)}</button>`);
    });
  }
  if (focus) {
    parts.push(buildArrowsSvg(focus.rects, focus.color));
    // 고른 체인 Seat 만 또렷하게 — Seat 클래스는 동기화 때 덮이므로 data-seat-id 선택자로
    const sel = focus.ids.map((sid) => `[data-seat-id="${cssEscape(sid)}"]`);
    parts.push(
      `<style>.canvas-inner.gl-chain-focusing > .seat-box${sel.map((x) => `:not(${x})`).join("")}{opacity:.28}` +
        `.canvas-inner.gl-chain-focusing > .seat-box:is(${sel.join(",")}){outline:2px solid ${focus.color}!important;outline-offset:2px!important}` +
        `.canvas-inner.gl-chain-focusing .gl-chain-tag:not([data-chain-tag="${cssEscape(focus.chainId)}"]){opacity:.28}</style>`
    );
  }
  inner.classList.toggle("gl-chain-focusing", !!focus);
  const html = parts.join("");
  if (layer.innerHTML !== html) layer.innerHTML = html;
  if (viewport) renderLegend(viewport, chains, focusId);
  afterRender();
}

/** 태그에 마우스를 올리면 그 체인을 잠깐 또렷하게, 누르면(시작 태그 제외) 고정 */
function wireLayerHover(layer) {
  layer.addEventListener("mouseover", (e) => {
    const tag = e.target.closest?.("[data-chain-tag]");
    const id = tag ? String(tag.getAttribute("data-chain-tag") || "") : "";
    if (id && id !== hoverChainId) {
      hoverChainId = id;
      scheduleChainGroupsRender();
    }
  });
  layer.addEventListener("mouseout", (e) => {
    const from = e.target.closest?.("[data-chain-tag]");
    const to = e.relatedTarget?.closest?.("[data-chain-tag]");
    if (from && !to && hoverChainId) {
      hoverChainId = "";
      scheduleChainGroupsRender();
    }
  });
  layer.addEventListener("click", (e) => {
    const tag = e.target.closest?.("[data-chain-tag]:not(.is-head)");
    if (!tag) return;
    e.preventDefault();
    e.stopPropagation();
    const id = String(tag.getAttribute("data-chain-tag") || "");
    setPinnedChain(id === pinnedChainId ? "" : id);
  });
}

window.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !pinnedChainId) return;
  const tag = (document.activeElement && document.activeElement.tagName) || "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
  if (document.querySelector(".gl-insight-modal, .global-seat-edit-modal--open")) return;
  setPinnedChain("");
});

/** 배치도에서 선택 모드(rotation-settings.js)가 다시 그릴 때마다 선택 번호를 다시 붙이도록 */
let afterRenderHook = null;
export function setChainGroupsAfterRender(fn) {
  afterRenderHook = typeof fn === "function" ? fn : null;
}
function afterRender() {
  try {
    afterRenderHook?.();
  } catch (err) {
    console.warn("chain groups after-render:", err);
  }
}

/** Seat 를 끄는 중 등 — 다음 프레임에 한 번만 다시 그림 */
export function scheduleChainGroupsRender() {
  if (rafId) return;
  rafId = requestAnimationFrame(() => {
    rafId = 0;
    renderChainGroups();
  });
}
