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

const PAD = 10;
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
    const boxes = ids.map((sid) => ({ sid, box: findBox(inner, String(sid)) })).filter((x) => x.box);
    if (!boxes.length) continue;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const { box } of boxes) {
      const x = Number.parseFloat(box.style.left || "0") || 0;
      const y = Number.parseFloat(box.style.top || "0") || 0;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x + box.offsetWidth);
      maxY = Math.max(maxY, y + box.offsetHeight);
    }
    const off = cfg.enabled !== true || ch.enabled === false;
    const letter = letters[chainId] || "?";
    parts.push(`
      <div class="gl-chain-group ${off ? "is-off" : ""}" style="left:${minX - PAD}px;top:${minY - PAD}px;width:${maxX - minX + PAD * 2}px;height:${maxY - minY + PAD * 2}px">
        <button type="button" class="gl-chain-tab" data-chain-open="${escapeHtml(chainId)}" title="${escapeHtml(ch.name || "체인")} — 눌러서 설정">${escapeHtml(letter)}${off ? " · 꺼짐" : ""}</button>
      </div>`);
    ids.forEach((sid, i) => {
      const box = boxes.find((b) => b.sid === sid)?.box;
      if (!box) return;
      const x = Number.parseFloat(box.style.left || "0") || 0;
      const y = Number.parseFloat(box.style.top || "0") || 0;
      const isHead = i === 0;
      const isLast = i === ids.length - 1;
      const label = isHead ? `${letter}▶` : `${letter}${i + 1}${isLast ? " ☕" : ""}`;
      parts.push(
        `<span class="gl-chain-order ${isHead ? "is-head" : ""} ${isLast ? "is-last" : ""} ${off ? "is-off" : ""}" style="left:${x - 7}px;top:${y - 9}px" title="${escapeHtml(isHead ? "체인 첫 테이블" : isLast ? "마지막 — 여기서 밀리면 휴식" : `${i + 1}번째`)}">${escapeHtml(label)}</span>`
      );
    });
  }
  const html = parts.join("");
  if (layer.innerHTML !== html) layer.innerHTML = html;
}

/** Seat 를 끄는 중 등 — 다음 프레임에 한 번만 다시 그림 */
export function scheduleChainGroupsRender() {
  if (rafId) return;
  rafId = requestAnimationFrame(() => {
    rafId = 0;
    renderChainGroups();
  });
}
