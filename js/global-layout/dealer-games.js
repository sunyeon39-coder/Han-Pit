/**
 * 딜러 게임 가능 표시 — 카드(이벤트)마다 필요한 게임(PLO · Mixed …)을 정하고,
 * 딜러마다 할 수 있는 게임 태그를 달아 둔다.
 *  - 교대 추천: 게임이 정해진 카드의 Seat 에는 그 태그가 있는 딜러만 짝짓는다.
 *  - 임시 배치: 태그 없는 딜러를 넣으려 하면 한 번 묻는다.
 *  - 대기 목록: 이름 옆에 작은 태그 칩.
 * 저장 위치: tournaments/{tid}/global_waiting_meta/dealerGames
 *   { games: ["PLO", …], cards: { eventId: "PLO" }, dealers: { "u:uid" | "n:이름": ["PLO", …] },
 *     names: { "u:uid": "이름" } }  ← 지금 없는 딜러도 이름으로 보이게 저장 시 같이 남김
 */
import { db } from "../firebase.js";
import {
  deleteField,
  doc,
  FieldPath,
  getDoc,
  onSnapshot,
  serverTimestamp,
  setDoc,
  updateDoc
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { GL } from "./state.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import { escapeHtml, isEmptyPerson } from "./utils.js";
import { getCurrentTournamentWaiting } from "./waiting.js";
import { showToast } from "../shared/toast.js";

export const DEALER_GAMES_DOC = "dealerGames";
const DEFAULT_GAMES = ["PLO", "Mixed"];

function configRef(tid) {
  return doc(db, "tournaments", String(tid || "").trim(), "global_waiting_meta", DEALER_GAMES_DOC);
}

function emptyConfig() {
  return { games: [...DEFAULT_GAMES], cards: {}, dealers: {}, names: {} };
}

function normalizeConfig(data = {}) {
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
  const dealers = {};
  if (data.dealers && typeof data.dealers === "object") {
    for (const [k, v] of Object.entries(data.dealers)) {
      const list = Array.isArray(v) ? v.map((g) => String(g || "").trim()).filter(Boolean) : [];
      if (k && list.length) dealers[k] = [...new Set(list)];
    }
  }
  const names = {};
  if (data.names && typeof data.names === "object") {
    for (const [k, v] of Object.entries(data.names)) {
      const n = String(v || "").trim();
      if (dealers[k] && n) names[k] = n;
    }
  }
  return { games, cards, dealers, names };
}

export function getDealerGamesConfig() {
  return GL.dealerGamesConfig || emptyConfig();
}

/* ---------------- 구독 ---------------- */

let unsub = null;
let watchTid = "";

export function watchDealerGames(tid, onChange) {
  const next = String(tid || "").trim();
  if (unsub && watchTid === next) return stopDealerGamesWatch;
  stopDealerGamesWatch();
  watchTid = next;
  GL.dealerGamesConfig = emptyConfig();
  if (!next) return stopDealerGamesWatch;
  unsub = onSnapshot(
    configRef(next),
    (snap) => {
      GL.dealerGamesConfig = normalizeConfig(snap.exists() ? snap.data() || {} : {});
      onChange?.();
      if (modalEl && !modalDirty) renderModal();
    },
    (err) => console.warn("dealer games watch:", err?.code || err)
  );
  return stopDealerGamesWatch;
}

export function stopDealerGamesWatch() {
  if (unsub) unsub();
  unsub = null;
  watchTid = "";
}

/**
 * 게임 종류·딜러 태그만 저장한다. 카드별 게임(cards)은 대회 화면 카드 관리가 따로 쓰므로
 * 통째로 덮어쓰지 않는다(그 사이 다른 관리자가 정한 카드 게임이 지워지지 않게).
 * 지운 게임을 쓰던 카드 지정만 골라서 지운다.
 */
async function saveDealerGamesConfig(config) {
  const tid = String(GL.tournamentId || "").trim();
  if (!tid || !canManageGlobalLayoutOps()) throw new Error("not_allowed");
  const c = normalizeConfig(config);
  const liveCards = getDealerGamesConfig().cards || {};
  const staleCardIds = Object.keys(liveCards).filter((id) => !c.games.includes(liveCards[id]));
  const ref = configRef(tid);
  const now = Date.now();
  try {
    const args = [
      new FieldPath("games"), c.games,
      new FieldPath("dealers"), c.dealers,
      new FieldPath("names"), c.names,
      new FieldPath("updatedAt"), now,
      new FieldPath("updatedAtServer"), serverTimestamp()
    ];
    for (const id of staleCardIds) args.push(new FieldPath("cards", id), deleteField());
    await updateDoc(ref, ...args);
  } catch (err) {
    if (String(err?.code || "") !== "not-found") throw err;
    await setDoc(ref, { games: c.games, dealers: c.dealers, names: c.names, cards: {}, updatedAt: now, updatedAtServer: serverTimestamp() });
  }
}

/* ---------------- 조회 ---------------- */

/** 사람 → 저장 키 (계정이 있으면 uid, 없으면 이름) */
export function dealerKey(person = {}) {
  const uid = String(person.uid || person.personUid || "").trim();
  if (uid) return `u:${uid}`;
  const name = String(person.name || person.person || "").trim();
  return name && !isEmptyPerson(name) ? `n:${name}` : "";
}

/** 이 사람이 할 수 있는 게임 목록 (uid 키 → 없으면 이름 키) */
export function dealerGamesOf(person = {}) {
  const { dealers } = getDealerGamesConfig();
  const uid = String(person.uid || person.personUid || "").trim();
  const name = String(person.name || person.person || "").trim();
  return (uid && dealers[`u:${uid}`]) || (name && dealers[`n:${name}`]) || [];
}

export function seatEventId(seat = {}) {
  return String(seat.currentEventId || seat.mappedEventId || "").trim();
}

/** 이 Seat(카드)에 필요한 게임 — 없으면 "" */
export function requiredGameForSeat(seat) {
  const eid = seatEventId(seat || {});
  return eid ? getDealerGamesConfig().cards[eid] || "" : "";
}

/** 게임 조건 없음 · 또는 태그가 있음 → true */
export function canDealSeat(person, seat) {
  const need = requiredGameForSeat(seat);
  return !need || dealerGamesOf(person).includes(need);
}

/** 임시 배치 직전 확인 — 태그가 없으면 한 번 묻는다 */
export function confirmDealerGameForSeat(seatId, waiting) {
  const sid = String(seatId || "").trim();
  const seat = (GL.globalSeats || []).find((s) => String(s?.seatId || "").trim() === sid);
  if (!seat || canDealSeat(waiting, seat)) return true;
  const need = requiredGameForSeat(seat);
  const label = String(seat.label ?? seat.no ?? "").trim();
  return window.confirm(
    `${waiting?.name || "이 딜러"} 님에게는 ${need} 태그가 없어요.\n` +
      `SEAT ${label || "-"} 카드는 ${need} 게임이에요. 그래도 배치할까요?`
  );
}

/** 대기 목록 이름 옆 칩 */
export function dealerGameChipsHtml(person) {
  const games = dealerGamesOf(person);
  if (!games.length) return "";
  return `<span class="gl-game-chips">${games
    .map((g) => `<span class="gl-game-chip">${escapeHtml(g)}</span>`)
    .join("")}</span>`;
}

/** 대기 목록 지문(다시 그릴지 판단)에 섞을 값 */
export function dealerGamesFingerprint() {
  const c = getDealerGamesConfig();
  return JSON.stringify([c.games, c.dealers]);
}

/* ---------------- 설정 창 ---------------- */

let modalEl = null;
let draft = null;
let modalDirty = false;
let dealerQuery = "";

function knownDealers() {
  const map = new Map();
  const add = (p, where) => {
    const key = dealerKey(p);
    const name = String(p.name || p.person || "").trim();
    if (!key || !name || isEmptyPerson(name)) return;
    if (!map.has(key)) map.set(key, { key, name, where });
  };
  for (const s of GL.globalSeats || []) {
    add({ uid: s.personUid, name: s.person }, `SEAT ${String(s.label ?? s.no ?? "").trim()}`);
  }
  for (const w of getCurrentTournamentWaiting() || []) add({ uid: w.uid, name: w.name }, "대기");
  for (const key of Object.keys(draft?.dealers || {})) {
    if (map.has(key)) continue;
    const name = lookupDealerName(key);
    if (!name && key.startsWith("u:")) requestUserName(key.slice(2));
    map.set(key, { key, name: name || "이름 확인 중…", where: "" });
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name, "ko"));
}

/** 지금 앉아 있거나 대기 중이 아닌 딜러 이름 — 출석 기록 → 저장해 둔 이름 → 사용자 문서 */
const fetchedUserNames = new Map();
function lookupDealerName(key) {
  if (key.startsWith("n:")) return key.slice(2);
  const uid = key.slice(2);
  const att = GL.attendanceByUid?.get?.(uid);
  return (
    String(att?.nickname || att?.name || "").trim() ||
    String(draft?.names?.[key] || "").trim() ||
    String(fetchedUserNames.get(uid) || "").trim()
  );
}

function requestUserName(uid) {
  if (!uid || fetchedUserNames.has(uid)) return;
  fetchedUserNames.set(uid, "");
  getDoc(doc(db, "users", uid))
    .then((snap) => {
      const d = snap.exists() ? snap.data() || {} : null;
      const n = String(d?.nickname || d?.name || d?.displayName || "").trim();
      fetchedUserNames.set(uid, n || (d ? "(이름 없는 계정)" : "(삭제된 계정)"));
      if (modalEl) renderModal();
    })
    .catch(() => {
      fetchedUserNames.set(uid, "(이름 확인 불가)");
      if (modalEl) renderModal();
    });
}

/** 저장할 때 태그가 있는 딜러 이름을 같이 남긴다 */
function namesForSave(dealers) {
  const live = new Map(knownDealers().map((d) => [d.key, d.name]));
  const names = {};
  for (const key of Object.keys(dealers || {})) {
    const n = key.startsWith("n:") ? "" : String(live.get(key) || "").trim();
    if (n && !n.startsWith("(") && n !== "이름 확인 중…") names[key] = n;
  }
  return names;
}

function modalBodyHtml() {
  const games = draft.games;
  const gamesHtml = `
    <div class="gl-games-sec">
      <div class="gl-games-sec__title">게임 종류</div>
      <div class="gl-games-list">
        ${games.map((g) => `<span class="gl-game-chip is-big">${escapeHtml(g)}<button type="button" data-game-del="${escapeHtml(g)}" aria-label="${escapeHtml(g)} 지우기">✕</button></span>`).join("")}
        <form class="gl-games-add" data-game-add-form>
          <input type="text" name="game" maxlength="16" placeholder="게임 추가" autocomplete="off" />
          <button type="submit" class="gl-games-add__btn">추가</button>
        </form>
      </div>
    </div>`;

  const dealersHtml = `
    <div class="gl-games-sec">
      <div class="gl-games-sec__title">딜러별 가능 게임 <span class="gl-games-sec__hint">눌러서 켜고 끄기 · 지금 앉아 있거나 대기 중인 사람</span></div>
      <input type="search" class="gl-games-search" data-dealer-search placeholder="이름 검색" value="${escapeHtml(dealerQuery)}" autocomplete="off" />
      <div class="gl-games-dealers">${dealersListHtml(games)}</div>
    </div>`;
  return gamesHtml + `<p class="gl-games-note">카드별 게임은 대회 화면 「카드 관리」에서 카드마다 정해요.</p>` + dealersHtml;
}

function dealersListHtml(games) {
  const q = dealerQuery.trim().toLowerCase();
  const dealers = knownDealers().filter((d) => !q || d.name.toLowerCase().includes(q));
  return `
        ${dealers.length
          ? dealers
              .map((d) => {
                const has = draft.dealers[d.key] || [];
                return `
          <div class="gl-games-dealer">
            <span class="gl-games-dealer__name">${escapeHtml(d.name)}</span>
            <span class="gl-games-dealer__where">${escapeHtml(d.where)}</span>
            <span class="gl-games-dealer__tags">${games
              .map((g) => `<button type="button" class="gl-game-toggle ${has.includes(g) ? "is-on" : ""}" data-dealer-key="${escapeHtml(d.key)}" data-dealer-game="${escapeHtml(g)}">${escapeHtml(g)}</button>`)
              .join("")}</span>
          </div>`;
              })
              .join("")
          : `<div class="gl-games-empty">딜러가 없어요.</div>`}`;
}

function renderModal({ keepSearchFocus = false } = {}) {
  if (!modalEl) return;
  if (!modalDirty) draft = structuredClone(getDealerGamesConfig());
  const body = modalEl.querySelector(".gl-insight-modal__body");
  const scroll = body.scrollTop;
  // 검색칸에 입력 중이면 검색칸은 그대로 두고 목록만 바꾼다 — 칸을 새로 그리면 한글 조합이 끊겨
  // "ㅎ ㅏ ㄴ"처럼 한 글자씩 들어갔다
  const searchEl = body.querySelector("[data-dealer-search]");
  const listEl = body.querySelector(".gl-games-dealers");
  if (searchEl && listEl && (keepSearchFocus || document.activeElement === searchEl)) {
    listEl.innerHTML = dealersListHtml(draft.games);
    const save = modalEl.querySelector("[data-games-save]");
    if (save) save.disabled = !modalDirty;
    return;
  }
  body.innerHTML = modalBodyHtml();
  body.scrollTop = scroll;
  if (keepSearchFocus) {
    const inp = body.querySelector("[data-dealer-search]");
    inp?.focus();
    inp?.setSelectionRange(inp.value.length, inp.value.length);
  }
  const save = modalEl.querySelector("[data-games-save]");
  if (save) save.disabled = !modalDirty;
}

function closeModal() {
  modalEl?.remove();
  modalEl = null;
  draft = null;
  modalDirty = false;
  document.removeEventListener("keydown", onKey, true);
}

function onKey(e) {
  if (e.key === "Escape" && modalEl) {
    e.stopPropagation();
    if (modalDirty && !window.confirm("저장하지 않은 변경이 있어요. 닫을까요?")) return;
    closeModal();
  }
}

function markDirty() {
  modalDirty = true;
  renderModal();
}

export function openDealerGamesModal() {
  if (!canManageGlobalLayoutOps()) return;
  closeModal();
  dealerQuery = "";
  modalEl = document.createElement("div");
  modalEl.className = "gl-insight-modal gl-games-modal";
  modalEl.setAttribute("role", "dialog");
  modalEl.setAttribute("aria-modal", "true");
  modalEl.innerHTML = `
    <div class="gl-insight-modal__backdrop" data-games-close></div>
    <div class="gl-insight-modal__card">
      <div class="gl-insight-modal__head">
        <h2 class="gl-insight-modal__title">게임 태그</h2>
        <button type="button" class="gl-insight-modal__x" data-games-close aria-label="닫기">✕</button>
      </div>
      <div class="gl-insight-modal__body"></div>
      <div class="gl-insight-modal__foot">
        <button type="button" class="pill-inline" data-games-close>닫기</button>
        <button type="button" class="pill-inline primary" data-games-save disabled>저장</button>
      </div>
    </div>`;
  modalEl.addEventListener("click", onClick);
  modalEl.addEventListener("input", onInput);
  modalEl.addEventListener("submit", onSubmit);
  document.body.appendChild(modalEl);
  document.addEventListener("keydown", onKey, true);
  renderModal();
}

function onClick(e) {
  if (e.target.closest("[data-games-close]")) {
    if (modalDirty && !window.confirm("저장하지 않은 변경이 있어요. 닫을까요?")) return;
    closeModal();
    return;
  }
  const del = e.target.closest("[data-game-del]");
  if (del) {
    const g = del.getAttribute("data-game-del");
    const used = Object.values(getDealerGamesConfig().cards || {}).filter((x) => x === g).length;
    if (used && !window.confirm(`${g} 게임을 지우면 이 게임으로 정한 카드 ${used}개의 게임 지정도 지워져요. 지울까요?`)) return;
    draft.games = draft.games.filter((x) => x !== g);
    for (const k of Object.keys(draft.dealers)) draft.dealers[k] = draft.dealers[k].filter((x) => x !== g);
    markDirty();
    return;
  }
  const tog = e.target.closest("[data-dealer-key][data-dealer-game]");
  if (tog) {
    const key = tog.getAttribute("data-dealer-key");
    const g = tog.getAttribute("data-dealer-game");
    const list = new Set(draft.dealers[key] || []);
    if (list.has(g)) list.delete(g);
    else list.add(g);
    draft.dealers[key] = [...list];
    markDirty();
    return;
  }
  const save = e.target.closest("[data-games-save]");
  if (save) {
    save.disabled = true;
    save.textContent = "저장 중…";
    saveDealerGamesConfig({ ...draft, names: namesForSave(draft.dealers) })
      .then(() => {
        modalDirty = false;
        showToast("게임 태그를 저장했어요.");
        closeModal();
      })
      .catch((err) => {
        console.warn("dealer games save:", err);
        showToast("저장하지 못했어요. 다시 시도해 주세요.");
        save.disabled = false;
        save.textContent = "저장";
      });
  }
}

function onInput(e) {
  const inp = e.target.closest("[data-dealer-search]");
  if (!inp) return;
  dealerQuery = inp.value;
  if (!modalDirty) draft = structuredClone(getDealerGamesConfig());
  renderModal({ keepSearchFocus: true });
}

function onSubmit(e) {
  const form = e.target.closest("[data-game-add-form]");
  if (!form) return;
  e.preventDefault();
  const g = String(form.elements.game?.value || "").trim();
  if (!g) return;
  if (!draft.games.includes(g)) draft.games.push(g);
  markDirty();
  modalEl?.querySelector("[data-game-add-form] input")?.focus();
}

/* ---------------- 앉은 뒤 표시 (Seat 박스 · Seat 목록 · 불일치 알림) ---------------- */

/**
 * 이 Seat 의 게임 표시 상태 — { game, mismatch }
 * 판정 대상은 "지금 그 자리에 보이는 사람": 임시 배치 중이면 그 대기자, 아니면 앉은 사람.
 */
export function seatGameState(seat) {
  const game = requiredGameForSeat(seat);
  if (!game) return null;
  const sid = String(seat?.seatId || "").trim();
  const pending = sid ? GL.pendingSeatAssignments?.get(sid) : null;
  let person = null;
  if (pending?.waiting) person = { uid: pending.waiting.uid, name: pending.waiting.name };
  else if (!isEmptyPerson(String(seat?.person || "").trim())) person = { uid: seat.personUid, name: seat.person };
  // 불일치 경고는 관리자 판단용 — 근무자 화면엔 게임 이름만
  const mismatch = canManageGlobalLayoutOps() && Boolean(person) && !dealerGamesOf(person).includes(game);
  return { game, mismatch };
}

/** Seat 박스(캔버스) 위쪽 테두리에 거는 배지 */
export function seatGameBadgeHtml(state) {
  if (!state) return "";
  return `<span class="gl-seat-game ${state.mismatch ? "is-mismatch" : ""}" title="${escapeHtml(
    state.mismatch ? `${state.game} 카드인데 앉은 딜러에게 ${state.game} 태그가 없어요` : `${state.game} 카드`
  )}">${state.mismatch ? "⚠ " : ""}${escapeHtml(state.game)}</span>`;
}

/** Seat 목록 줄 번호 옆 칩 */
export function seatGameRowChipHtml(state) {
  if (!state) return "";
  return `<span class="gl-row-game ${state.mismatch ? "is-mismatch" : ""}">${state.mismatch ? "⚠ " : ""}${escapeHtml(state.game)}</span>`;
}

/** Seat 목록 지문(다시 그릴지 판단)에 섞을 값 */
export function dealerGamesSeatFingerprint() {
  const c = getDealerGamesConfig();
  return JSON.stringify([c.cards, c.dealers]);
}

function mismatchSeats() {
  const out = [];
  for (const s of GL.globalSeats || []) {
    if (seatGameState(s)?.mismatch) out.push(s);
  }
  return out.sort((a, b) =>
    String(a.label ?? a.no ?? "").localeCompare(String(b.label ?? b.no ?? ""), "ko", { numeric: true })
  );
}

let alertCursor = 0;

/** Seat 칸 머리에 "⚠ 게임 불일치 N석" — 누를 때마다 다음 Seat 로 이동 */
export function updateGameMismatchAlert() {
  const head = document.querySelector(".global-pc-ops-col--seat .global-pc-ops-col__head");
  if (!head) return;
  let btn = head.querySelector("[data-game-mismatch]");
  const list = canManageGlobalLayoutOps() ? mismatchSeats() : [];
  if (!list.length) {
    btn?.remove();
    alertCursor = 0;
    return;
  }
  if (!btn) {
    btn = document.createElement("button");
    btn.type = "button";
    btn.className = "gl-game-alert";
    btn.setAttribute("data-game-mismatch", "");
    btn.addEventListener("click", () => {
      const seats = mismatchSeats();
      if (!seats.length) return;
      const s = seats[alertCursor % seats.length];
      alertCursor += 1;
      import("./dealer-finder.js").then((m) => m.goToSeat(String(s.seatId || "").trim()));
    });
    head.appendChild(btn);
  }
  const text = `⚠ 게임 불일치 ${list.length}석`;
  if (btn.__srcText !== text) {
    btn.textContent = text;
    btn.__srcText = text;
  }
  btn.title = `${list.map((s) => `SEAT ${String(s.label ?? s.no ?? "").trim()}`).join(", ")} — 누를 때마다 다음 Seat 로 이동`;
}
