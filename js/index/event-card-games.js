/**
 * 이벤트 카드 게임(PLO · Mixed …) — 카드 관리에서 카드마다 하나 고른다.
 * 저장 위치는 통합 배치도 게임 태그와 같은 문서:
 *   tournaments/{tid}/global_waiting_meta/dealerGames  { games: [...], cards: { 이벤트문서ID: "PLO" } }
 * 대회 화면 이벤트 카드에는 상태 칩 앞에 게임 칩을 붙인다.
 */
import { db } from "../firebase.js";
import {
  deleteField,
  doc,
  onSnapshot,
  serverTimestamp,
  setDoc
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { escapeHtml } from "../shared/dom-utils.js";
import { getTournamentId } from "./core-utils.js";

const DEFAULT_GAMES = ["PLO", "Mixed"];

let config = { games: [...DEFAULT_GAMES], cards: {} };
let watchTid = "";
let unsub = null;
let selected = "";
const listeners = new Set();

function ref(tid) {
  return doc(db, "tournaments", tid, "global_waiting_meta", "dealerGames");
}

function normalize(data = {}) {
  const games = Array.isArray(data.games)
    ? [...new Set(data.games.map((g) => String(g || "").trim()).filter(Boolean))]
    : [...DEFAULT_GAMES];
  const cards = {};
  if (data.cards && typeof data.cards === "object") {
    for (const [k, v] of Object.entries(data.cards)) {
      const g = String(v || "").trim();
      if (k && g) cards[k] = g;
    }
  }
  return { games, cards };
}

/** 게임 설정 구독 (대회가 바뀌면 다시) — 바뀌면 onChange 들을 부른다 */
export function ensureCardGamesWatch(onChange) {
  if (onChange) listeners.add(onChange);
  const tid = getTournamentId();
  if (!tid || (unsub && watchTid === tid)) return;
  unsub?.();
  watchTid = tid;
  unsub = onSnapshot(
    ref(tid),
    (snap) => {
      const next = normalize(snap.exists() ? snap.data() || {} : {});
      const changed = JSON.stringify(next) !== JSON.stringify(config);
      config = next;
      if (changed) for (const fn of listeners) fn();
    },
    (err) => console.warn("card games watch:", err?.code || err)
  );
}

export function cardGameOf(eventId) {
  return config.cards[String(eventId || "").trim()] || "";
}

/** 대회 화면 이벤트 카드 · 카드 목록용 칩 */
export function cardGamePillHtml(eventId, cls = "pill-game") {
  const g = cardGameOf(eventId);
  return g ? `<span class="${cls}">${escapeHtml(g)}</span>` : "";
}

/* ---------------- 카드 관리 폼의 「게임」 줄 ---------------- */

export function setFormCardGame(game) {
  selected = String(game || "").trim();
  renderFormGameRow();
}

export function getFormCardGame() {
  return selected;
}

export function renderFormGameRow() {
  const host = document.getElementById("eventCardGame");
  if (!host) return;
  const games = [...config.games];
  if (selected && !games.includes(selected)) games.push(selected);
  const btn = (value, label, extra = "") =>
    `<button type="button" class="event-card-game__opt ${extra} ${selected === value ? "is-on" : ""}" data-card-game="${escapeHtml(value)}" aria-pressed="${selected === value}">${escapeHtml(label)}</button>`;
  host.innerHTML =
    btn("", "없음", "is-none") +
    games.map((g) => btn(g, g)).join("") +
    `<button type="button" class="event-card-game__opt is-add" data-card-game-add>+ 추가</button>`;
  const hint = document.getElementById("eventCardGameHint");
  if (hint) {
    hint.textContent = selected
      ? `이 카드 Seat 에는 ${selected} 태그 있는 딜러만 교대 추천돼요`
      : "PLO · Mixed 처럼 특별한 게임일 때만 고르세요";
  }
}

async function addGame() {
  const name = String(window.prompt("추가할 게임 이름 (예: Stud)") || "").trim().slice(0, 16);
  if (!name) return;
  const tid = getTournamentId();
  if (!tid) return;
  const games = config.games.includes(name) ? config.games : [...config.games, name];
  try {
    await setDoc(ref(tid), { games, updatedAt: Date.now(), updatedAtServer: serverTimestamp() }, { merge: true });
    config = { ...config, games };
    setFormCardGame(name);
  } catch (err) {
    console.warn("add game:", err);
    alert("게임을 추가하지 못했습니다.");
  }
}

let wired = false;
export function wireFormGameRowOnce() {
  if (wired) return;
  const host = document.getElementById("eventCardGame");
  if (!host) return;
  wired = true;
  host.addEventListener("click", (e) => {
    if (e.target.closest("[data-card-game-add]")) {
      void addGame();
      return;
    }
    const opt = e.target.closest("[data-card-game]");
    if (opt) setFormCardGame(opt.getAttribute("data-card-game"));
  });
}

/** 카드 저장 직후 — 이 카드(이벤트 문서 ID)의 게임을 저장 */
export async function saveCardGame(eventId, game = selected) {
  const tid = getTournamentId();
  const eid = String(eventId || "").trim();
  if (!tid || !eid) return;
  if ((config.cards[eid] || "") === (game || "")) return;
  const data = {
    cards: { [eid]: game ? game : deleteField() },
    updatedAt: Date.now(),
    updatedAtServer: serverTimestamp()
  };
  // 문서가 처음 생기면 기본 게임 목록도 같이 넣는다(없으면 게임 목록이 비어 보인다)
  if (!watchTid || !Object.keys(config.cards).length) data.games = config.games;
  await setDoc(ref(tid), data, { merge: true });
  const cards = { ...config.cards };
  if (game) cards[eid] = game;
  else delete cards[eid];
  config = { ...config, cards };
  for (const fn of listeners) fn();
}
