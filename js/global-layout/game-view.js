/**
 * 게임별 보기 — 캔버스 위 줄의 게임 칩(PLO · Mixed …)을 누르면
 *   · 그 게임 카드의 Seat           → 보라 테두리
 *   · 그 게임을 할 수 있는 딜러가 앉은 다른 Seat → 청록 테두리 (옮길 후보)
 *   · 나머지                          → 흐리게
 * 다시 누르거나 Esc 로 끈다. 체인 보기와 같은 방식(Seat 클래스 대신 data-seat-id 선택자 스타일).
 */
import { GL } from "./state.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import { escapeHtml, isEmptyPerson } from "./utils.js";
import { getCurrentTournamentWaiting } from "./waiting.js";
import { ensureCanvasLegendBar } from "./canvas-legend-bar.js";
import { dealerGamesOf, getDealerGamesConfig, requiredGameForSeat } from "./dealer-games.js";

const CARD_COLOR = "#c67cff";
const ABLE_COLOR = "#3ddbc4";

let focusGame = "";

function cssEscape(v) {
  return typeof CSS !== "undefined" && CSS.escape ? CSS.escape(v) : String(v).replace(/["\\]/g, "\\$&");
}

/** 게임별 집계 — 카드 Seat · 그 게임이 가능한 딜러(앉은 사람 + 대기) */
function summarize() {
  const { games } = getDealerGamesConfig();
  const seats = GL.globalSeats || [];
  const waiting = getCurrentTournamentWaiting() || [];
  return games
    .map((game) => {
      const cardSeats = [];
      const ableSeats = [];
      for (const s of seats) {
        const sid = String(s?.seatId || "").trim();
        if (!sid) continue;
        const isCard = requiredGameForSeat(s) === game;
        if (isCard) cardSeats.push(sid);
        const occupied = !isEmptyPerson(String(s.person || "").trim());
        if (!isCard && occupied && dealerGamesOf({ uid: s.personUid, name: s.person }).includes(game)) {
          ableSeats.push(sid);
        }
      }
      const ableWaiting = waiting.filter((w) => dealerGamesOf({ uid: w.uid, name: w.name }).includes(game)).length;
      return { game, cardSeats, ableSeats, ableWaiting };
    })
    .filter((g) => g.cardSeats.length || g.ableSeats.length || g.ableWaiting);
}

function renderLegend(viewport, list) {
  const bar = ensureCanvasLegendBar(viewport);
  if (!bar) return;
  let legend = bar.querySelector(":scope > .gl-game-legend");
  if (!list.length) {
    legend?.remove();
    return;
  }
  if (!legend) {
    legend = document.createElement("div");
    legend.className = "gl-game-legend";
    legend.setAttribute("role", "toolbar");
    legend.setAttribute("aria-label", "게임별 보기");
    legend.addEventListener("click", onLegendClick);
  }
  if (legend.parentElement !== bar || bar.lastElementChild !== legend) bar.appendChild(legend);
  const chips = list
    .map((g) => {
      const on = focusGame === g.game;
      const people = g.ableSeats.length + g.ableWaiting;
      const title = `${g.game} 테이블 ${g.cardSeats.length}석 · ${g.game} 가능 딜러: 다른 Seat 에 ${g.ableSeats.length}명, 대기 ${g.ableWaiting}명 — 눌러서 보기`;
      return `<button type="button" class="gl-game-view-chip ${on ? "is-on" : ""} ${focusGame && !on ? "is-faded" : ""}" data-game-focus="${escapeHtml(g.game)}" title="${escapeHtml(title)}"><i>${escapeHtml(g.game)}</i>${g.cardSeats.length}석 · 가능 ${people}명</button>`;
    })
    .join("");
  const key = focusGame
    ? `<span class="gl-game-view-key"><b style="--c:${CARD_COLOR}"></b>${escapeHtml(focusGame)} 테이블<b style="--c:${ABLE_COLOR}"></b>${escapeHtml(focusGame)} 가능 딜러</span><button type="button" class="gl-game-view-chip gl-game-view-chip--all" data-game-focus="">끄기</button>`
    : "";
  const html = `<span class="gl-game-legend__label">게임</span>${chips}${key}`;
  if (legend.__srcHtml !== html) {
    legend.innerHTML = html;
    legend.__srcHtml = html;
  }
}

function onLegendClick(e) {
  const btn = e.target.closest?.("[data-game-focus]");
  if (!btn) return;
  e.preventDefault();
  e.stopPropagation();
  const g = String(btn.getAttribute("data-game-focus") || "");
  setGameFocus(g && g !== focusGame ? g : "");
}

export function setGameFocus(game) {
  focusGame = game || "";
  renderGameView();
}

export function renderGameView() {
  const inner = GL.app?.querySelector(".pc-canvas .canvas-inner");
  const viewport = GL.app?.querySelector(".layout-canvas-viewport");
  if (!inner) return;
  const list = canManageGlobalLayoutOps() ? summarize() : [];
  if (focusGame && !list.some((g) => g.game === focusGame)) focusGame = "";
  if (viewport) renderLegend(viewport, list);

  let style = inner.querySelector(":scope > style[data-game-view]");
  const focus = list.find((g) => g.game === focusGame) || null;
  if (!focus) {
    style?.remove();
    inner.classList.remove("gl-game-focusing");
    return;
  }
  const sel = (ids) => ids.map((sid) => `[data-seat-id="${cssEscape(sid)}"]`);
  const card = sel(focus.cardSeats);
  const able = sel(focus.ableSeats);
  const lit = [...card, ...able];
  let css = `.canvas-inner.gl-game-focusing > .seat-box${lit.map((x) => `:not(${x})`).join("")}{opacity:.25}`;
  if (card.length) {
    css += `.canvas-inner.gl-game-focusing > .seat-box:is(${card.join(",")}){outline:2px solid ${CARD_COLOR}!important;outline-offset:2px!important}`;
  }
  if (able.length) {
    css += `.canvas-inner.gl-game-focusing > .seat-box:is(${able.join(",")}){outline:2px solid ${ABLE_COLOR}!important;outline-offset:2px!important}`;
  }
  if (!style) {
    style = document.createElement("style");
    style.setAttribute("data-game-view", "");
    inner.appendChild(style);
  }
  if (style.textContent !== css) style.textContent = css;
  inner.classList.add("gl-game-focusing");
}

window.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || !focusGame) return;
  const t = document.activeElement?.tagName || "";
  if (t === "INPUT" || t === "TEXTAREA" || t === "SELECT") return;
  if (document.querySelector(".gl-insight-modal, .gl-keys-help")) return;
  setGameFocus("");
});
