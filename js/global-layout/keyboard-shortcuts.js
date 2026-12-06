/**
 * PC 단축키 — 입력칸에 글을 쓰는 중이거나 창(팝업)이 열려 있으면 동작하지 않는다.
 *   /  딜러 찾기        R  교대 추천        G  게임 태그
 *   W  근무 요약        P  Seat 배치 모드   + − 0  확대 · 축소 · 맞춤
 *   Esc  선택 해제      ?  단축키 보기
 */
import { GL } from "./state.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import { focusDealerFinder } from "./dealer-finder.js";
import { openRotationSuggestModal, openWorkSummaryModal } from "./ops-insights.js";
import { openDealerGamesModal } from "./dealer-games.js";
import { syncMyWaitingPick } from "./waiting-picks.js";
import { flushOptimisticGlobalLayoutUi } from "./optimistic-seat-mutation.js";
import { escapeHtml } from "./utils.js";

const SHORTCUTS = [
  ["/", "딜러 찾기"],
  ["R", "교대 추천", true],
  ["G", "게임 태그", true],
  ["W", "근무 요약", true],
  ["P", "Seat 배치 모드 켜기·끄기", true],
  ["+  −", "확대 · 축소"],
  ["0", "화면 맞춤"],
  ["Esc", "선택 해제 · 창 닫기"],
  ["?", "이 도움말"]
];

function isTyping(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
}

function anyModalOpen() {
  if (document.querySelector(".gl-insight-modal, .gl-place-pop:not([hidden]), .seat-alert-modal")) return true;
  if (document.getElementById("globalSeatEditModal")?.classList.contains("global-seat-edit-modal--open")) return true;
  return [...document.querySelectorAll('[aria-modal="true"]')].some(
    (el) => !el.hidden && el.offsetParent !== null && el !== helpEl
  );
}

function clickBar(selector) {
  const btn = (GL.canvasZoomBar || document.getElementById("canvasZoomBar"))?.querySelector(selector);
  if (!btn || btn.hidden || btn.disabled) return false;
  btn.click();
  return true;
}

/* ---------------- 도움말 ---------------- */

let helpEl = null;

function closeHelp() {
  helpEl?.remove();
  helpEl = null;
}

export function toggleShortcutHelp() {
  if (helpEl) {
    closeHelp();
    return;
  }
  const admin = canManageGlobalLayoutOps();
  helpEl = document.createElement("div");
  helpEl.className = "gl-keys-help";
  helpEl.setAttribute("role", "dialog");
  helpEl.setAttribute("aria-modal", "true");
  helpEl.innerHTML = `
    <div class="gl-keys-help__backdrop" data-keys-close></div>
    <div class="gl-keys-help__card">
      <div class="gl-keys-help__head"><b>단축키</b><button type="button" data-keys-close aria-label="닫기">✕</button></div>
      <ul>
        ${SHORTCUTS.filter(([, , adminOnly]) => admin || !adminOnly)
          .map(([k, label]) => `<li><kbd>${escapeHtml(k)}</kbd><span>${escapeHtml(label)}</span></li>`)
          .join("")}
      </ul>
      <p>입력칸에 글을 쓰는 중에는 동작하지 않아요.</p>
    </div>`;
  helpEl.addEventListener("click", (e) => {
    if (e.target.closest("[data-keys-close]")) closeHelp();
  });
  document.body.appendChild(helpEl);
}

/* ---------------- 키 처리 ---------------- */

function clearSelection() {
  let changed = false;
  if (GL.selectedWaitingId) {
    GL.selectedWaitingId = "";
    void syncMyWaitingPick("");
    changed = true;
  }
  if (GL.selectedSeatIds?.size) {
    GL.selectedSeatIds.clear();
    changed = true;
  }
  if (changed) flushOptimisticGlobalLayoutUi();
  return changed;
}

function onKeydown(e) {
  if (e.defaultPrevented || e.isComposing) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (helpEl) {
    if (e.key === "Escape" || e.key === "?") {
      e.preventDefault();
      e.stopImmediatePropagation();
      closeHelp();
    }
    return;
  }
  if (isTyping(document.activeElement) || anyModalOpen()) return;
  if (document.body.classList.contains("gl-tv-open")) return;

  const admin = canManageGlobalLayoutOps();
  const k = e.key;
  const lower = k.length === 1 ? k.toLowerCase() : k;
  let handled = true;
  switch (lower) {
    case "/":
      handled = focusDealerFinder();
      break;
    case "?":
      toggleShortcutHelp();
      break;
    case "r":
    case "ㄱ":
      if (admin) openRotationSuggestModal();
      else handled = false;
      break;
    case "g":
    case "ㅎ":
      if (admin) openDealerGamesModal();
      else handled = false;
      break;
    case "w":
    case "ㅈ":
      if (admin) openWorkSummaryModal();
      else handled = false;
      break;
    case "p":
    case "ㅔ":
      handled = admin && clickBar("[data-place-toggle]");
      break;
    case "+":
    case "=":
      handled = clickBar("[data-zoom-in]");
      break;
    case "-":
    case "_":
      handled = clickBar("[data-zoom-out]");
      break;
    case "0":
      handled = clickBar("[data-zoom-reset]");
      break;
    case "Escape":
      // 선택이 있을 때만 여기서 처리 — 없으면 원래 Esc 동작(패널 닫기 등)으로 넘긴다
      handled = clearSelection();
      break;
    default:
      handled = false;
  }
  if (handled) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }
}

let bound = false;
export function wireKeyboardShortcutsOnce() {
  if (bound) return;
  bound = true;
  // 다른 Esc 처리(배치 모드 끄기, 체인 고정 풀기)보다 먼저 보되, 선택이 없으면 넘긴다
  window.addEventListener("keydown", onKeydown, true);
  document.addEventListener("click", (e) => {
    if (e.target.closest?.("[data-keys-help]")) toggleShortcutHelp();
  });
}
