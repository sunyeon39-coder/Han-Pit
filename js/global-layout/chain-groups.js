/**
 * 밀어내기 교대 체인 묶음 표시 (배치도 캔버스, 관리자 화면)
 *
 * 아이폰 폴더처럼 같은 체인의 Seat 들을 한 테두리로 감싸고, 위에 체인 글자(A, B…)를 단다.
 * 각 Seat 왼쪽 위에는 순서 배지 — 첫 테이블 ▶ (색 채움), 이후 2, 3…, 마지막(휴식 직전) ☕.
 * 체인마다 색을 바꾸지 않는다(색이 너무 많아짐) — 글자·순서로 구별.
 *
 * .canvas-inner 맨 앞에 레이어 하나를 두고 그 안에 그린다(Seat 아래에 깔림). Seat DOM 동기화는
 * .seat-box 만 건드리므로 레이어는 유지되고, 전체 다시 그리기 뒤엔 renderSeats 가 다시 부른다.
 */
import { GL } from "./state.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import { escapeHtml } from "./utils.js";
import { chainLetters, getRotationConfig } from "./rotation-chain.js";

const PAD = 8;
/** Seat 끼리 이어 주는 다리 굵기 — Seat 보다 확실히 가늘게 */
const BRIDGE = 14;
const RADIUS = 14;

/**
 * 가까운 것끼리 잇는 최소 연결(MST) — 순서대로 이으면 멀리 떨어진 Seat 사이로 선이 가로질러
 * 지저분해진다. 순서는 배지(A▶, A2…)가 알려 주므로 모양은 "가장 짧게 이어진 한 덩어리"면 된다.
 */
function minimalLinks(rects) {
  const c = rects.map((r) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 }));
  const inTree = new Set([0]);
  const links = [];
  while (inTree.size < rects.length) {
    let best = null;
    for (const i of inTree) {
      for (let j = 0; j < rects.length; j += 1) {
        if (inTree.has(j)) continue;
        const d = (c[i].x - c[j].x) ** 2 + (c[i].y - c[j].y) ** 2;
        if (!best || d < best.d) best = { i, j, d };
      }
    }
    if (!best) break;
    inTree.add(best.j);
    links.push([c[best.i], c[best.j]]);
  }
  return links;
}

/**
 * Seat 모양에 딱 맞춘 묶음 테두리 — 각 Seat 를 조금 키운 둥근 사각형 + 그 사이 다리를 합친 모양의
 * "바깥선"만 그린다(SVG 필터: 알파를 살짝 부풀린 것 − 원래 알파 = 테두리). 겹치는 곳은 하나로 합쳐진다.
 */
function buildChainShapeSvg(chainId, rects, off) {
  const m = PAD + 4;
  const minX = Math.min(...rects.map((r) => r.x)) - m;
  const minY = Math.min(...rects.map((r) => r.y)) - m;
  const maxX = Math.max(...rects.map((r) => r.x + r.w)) + m;
  const maxY = Math.max(...rects.map((r) => r.y + r.h)) + m;
  const w = Math.ceil(maxX - minX);
  const h = Math.ceil(maxY - minY);
  const fid = `glcf-${String(chainId).replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const ring = off ? "rgba(170,180,200,0.55)" : "rgba(151,117,250,0.9)";
  const fill = off ? "rgba(170,180,200,0)" : "rgba(112,72,232,0.10)";
  const shapes = [
    ...rects.map(
      (r) =>
        `<rect x="${r.x - PAD - minX}" y="${r.y - PAD - minY}" width="${r.w + PAD * 2}" height="${r.h + PAD * 2}" rx="${RADIUS}" ry="${RADIUS}"/>`
    ),
    ...minimalLinks(rects).map(
      ([a, b]) =>
        `<line x1="${a.x - minX}" y1="${a.y - minY}" x2="${b.x - minX}" y2="${b.y - minY}" stroke="#000" stroke-width="${BRIDGE}" stroke-linecap="round"/>`
    )
  ].join("");
  return `
    <svg class="gl-chain-shape ${off ? "is-off" : ""}" style="left:${minX}px;top:${minY}px" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" aria-hidden="true">
      <defs>
        <filter id="${fid}" x="-2%" y="-2%" width="104%" height="104%" color-interpolation-filters="sRGB">
          <feMorphology in="SourceAlpha" operator="dilate" radius="2" result="grown"/>
          <feComposite in="grown" in2="SourceAlpha" operator="out" result="edge"/>
          <feFlood flood-color="${ring}" result="ringColor"/>
          <feComposite in="ringColor" in2="edge" operator="in" result="ring"/>
          <feFlood flood-color="${fill}" result="fillColor"/>
          <feComposite in="fillColor" in2="SourceAlpha" operator="in" result="body"/>
          <feMerge><feMergeNode in="body"/><feMergeNode in="ring"/></feMerge>
        </filter>
      </defs>
      <g filter="url(#${fid})" fill="#000">${shapes}</g>
    </svg>`;
}
let rafId = 0;

function findBox(inner, seatId) {
  for (const box of inner.querySelectorAll(".seat-box[data-seat-id]")) {
    if (box.getAttribute("data-seat-id") === seatId) return box;
  }
  return null;
}

export function renderChainGroups() {
  const inner = GL.app?.querySelector(".pc-canvas .canvas-inner");
  if (!inner) return;
  let layer = inner.querySelector(":scope > .gl-chain-layer");
  const cfg = getRotationConfig();
  const chains = Object.entries(cfg.chains || {});
  if (!canManageGlobalLayoutOps() || !chains.length) {
    layer?.remove();
    afterRender();
    return;
  }
  if (!layer) {
    layer = document.createElement("div");
    layer.className = "gl-chain-layer";
    inner.insertBefore(layer, inner.firstChild);
  } else if (inner.firstChild !== layer) {
    inner.insertBefore(layer, inner.firstChild);
  }

  const letters = chainLetters(cfg.chains);
  const parts = [];
  for (const [chainId, ch] of chains) {
    const ids = Array.isArray(ch?.seatIds) ? ch.seatIds : [];
    const rects = ids
      .map((sid) => {
        const box = findBox(inner, String(sid));
        if (!box) return null;
        const x = Number.parseFloat(box.style.left || "0") || 0;
        const y = Number.parseFloat(box.style.top || "0") || 0;
        return { sid: String(sid), x, y, w: box.offsetWidth, h: box.offsetHeight };
      })
      .filter(Boolean);
    if (!rects.length) continue;
    const off = cfg.enabled !== true || ch.enabled === false;
    const letter = letters[chainId] || "?";
    parts.push(buildChainShapeSvg(chainId, rects, off));
    ids.forEach((sid, i) => {
      const r = rects.find((x) => x.sid === String(sid));
      if (!r) return;
      const isHead = i === 0;
      const isLast = i === ids.length - 1;
      const label = isHead ? `${letter} ▶ 시작` : isLast ? `${letter}${i + 1} ☕ 휴식` : `${letter}${i + 1}`;
      // 시작·끝 Seat 를 한 번 더 감싸는 고리 (Seat 아래 레이어 — 테두리만 Seat 바깥으로 보임)
      if ((isHead || isLast) && ids.length > 1) {
        parts.push(
          `<span class="gl-chain-mark ${isHead ? "is-head" : "is-last"} ${off ? "is-off" : ""}" style="left:${r.x - 4}px;top:${r.y - 4}px;width:${r.w + 8}px;height:${r.h + 8}px"></span>`
        );
      }
      const cls = `gl-chain-order ${isHead ? "is-head" : ""} ${isLast ? "is-last" : ""} ${off ? "is-off" : ""}`;
      const title = isHead
        ? `${ch.name || "체인"} — 첫 테이블 (눌러서 설정)${off ? " · 꺼짐" : ""}`
        : isLast
          ? "마지막 — 여기서 밀리면 휴식"
          : `${i + 1}번째`;
      const pos = `left:${r.x - 7}px;top:${r.y - 9}px`;
      parts.push(
        isHead
          ? `<button type="button" class="${cls} gl-chain-head" data-chain-open="${escapeHtml(chainId)}" style="${pos}" title="${escapeHtml(title)}">${escapeHtml(label)}${off ? " 꺼짐" : ""}</button>`
          : `<span class="${cls}" style="${pos}" title="${escapeHtml(title)}">${escapeHtml(label)}</span>`
      );
    });
  }
  const html = parts.join("");
  if (layer.innerHTML !== html) layer.innerHTML = html;
  afterRender();
}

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
