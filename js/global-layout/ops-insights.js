/**
 * 운영 보조 창 두 개 (관리자 전용, 읽기 + 임시 배치만 — Firestore 에 직접 쓰지 않는다)
 *
 * 1) 교대 추천: 빈 Seat 먼저, 그다음 오래 앉은 Seat 순으로(앉은 시간 제한 없음) 오래 기다린 대기자와 짝지어 보여주고,
 *    고른 줄만 "임시 배치"(stagePendingSeatAssignment)한다. 실제 저장은 기존 배치확인/즉시확인.
 * 2) 오늘 근무 요약: 운영일(06:00 시작) 기준으로 각 좌석의 seatHistory + 현재 착석을 합쳐
 *    사람별 총 근무 시간·배치 횟수·최장 연속·현재 상태를 보여준다.
 *    seatHistory 는 좌석당 최근 40건만 남고 삭제된 좌석은 global_seats_archive 에서 합친다. "대략치"임을 표시한다.
 */
import { GL } from "./state.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import {
  escapeHtml,
  isEmptyPerson,
  seatCanvasDigitsOnly,
  getGlobalSeatSeatedAtMs,
  isPersonInPostSwapGrace,
  toMillis
} from "./utils.js";
import {
  getCurrentTournamentWaiting,
  partitionWaitingForMobileDisplay,
  getWaitingDisplayStartMs
} from "./waiting.js";
import { stagePendingSeatAssignment } from "./pending-seat-assignments.js";
import { getRemoteStagedForSeat, getRemoteStagedForWaiting } from "./remote-staged-seats.js";
import { seatAlertKind } from "../shared/seat-alert.js";
import { renderSeats, renderWaiting } from "./panel-ui.js";
import { planChainForStaging, describeChainPlan, findActiveChainForSeat, getRotationConfig, getBlockedSeatIds } from "./rotation-chain.js";
import { showToast } from "../shared/toast.js";
import { seatHistoryReasonLabel } from "./seat-history.js";
import { dealerGamesOf, requiredGameForSeat } from "./dealer-games.js";
import { loadArchivedSeatHistorySince } from "../shared/seat-history-archive.js";

/* 삭제된 Seat 이력(global_seats_archive) — 근무 요약이 열릴 때·1분마다 다시 읽는다 */
let archivedSeats = [];
let archivedFor = "";
async function refreshArchivedSeats(nowMs = Date.now()) {
  const dayStart = operationalDayStartMs(nowMs);
  try {
    archivedSeats = await loadArchivedSeatHistorySince(GL.tournamentId, dayStart);
    archivedFor = `${GL.tournamentId}|${dayStart}`;
  } catch (err) {
    console.warn("work summary archive:", err?.code || err);
  }
}

const MIN = 60 * 1000;
const OP_DAY_START_HOUR = 6;

/* ---------------- 공통 모달 ---------------- */

let modalEl = null;
let modalKind = "";
let tickTimer = 0;

function closeModal() {
  if (tickTimer) clearInterval(tickTimer);
  tickTimer = 0;
  modalEl?.remove();
  modalEl = null;
  modalKind = "";
  document.removeEventListener("keydown", onModalKeydown, true);
}

function onModalKeydown(e) {
  if (e.key === "Escape" && modalEl) {
    e.stopPropagation();
    closeModal();
  }
}

function openModal(kind, title, bodyHtml, footHtml = "") {
  closeModal();
  modalKind = kind;
  modalEl = document.createElement("div");
  modalEl.className = "gl-insight-modal";
  modalEl.setAttribute("role", "dialog");
  modalEl.setAttribute("aria-modal", "true");
  modalEl.innerHTML = `
    <div class="gl-insight-modal__backdrop" data-insight-close></div>
    <div class="gl-insight-modal__card">
      <div class="gl-insight-modal__head">
        <h2 class="gl-insight-modal__title">${escapeHtml(title)}</h2>
        <button type="button" class="gl-insight-modal__x" data-insight-close aria-label="닫기">✕</button>
      </div>
      <div class="gl-insight-modal__body">${bodyHtml}</div>
      ${footHtml ? `<div class="gl-insight-modal__foot">${footHtml}</div>` : ""}
    </div>
  `;
  modalEl.addEventListener("click", onModalClick);
  modalEl.addEventListener("change", onModalChange);
  document.body.appendChild(modalEl);
  document.addEventListener("keydown", onModalKeydown, true);
}

function setModalBody(bodyHtml, footHtml) {
  if (!modalEl) return;
  const body = modalEl.querySelector(".gl-insight-modal__body");
  if (body) body.innerHTML = bodyHtml;
  const foot = modalEl.querySelector(".gl-insight-modal__foot");
  if (foot && footHtml !== undefined) foot.innerHTML = footHtml;
}

function fmtShort(ms) {
  const totalMin = Math.floor(Math.max(0, ms) / MIN);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h ? `${h}시간 ${m}분` : `${m}분`;
}

function seatLabel(s) {
  return `SEAT ${seatCanvasDigitsOnly(s?.label, s?.no) || String(s?.label ?? s?.no ?? "").trim() || "-"}`;
}

function personKey({ uid = "", name = "" } = {}) {
  const u = String(uid || "").trim();
  if (u) return `u:${u}`;
  return `n:${String(name || "").trim()}`;
}

/* ---------------- 1) 교대 추천 ---------------- */

/** 추천 종류 필터 — 빈 Seat 채우기(fill) / 오래 앉은 Seat 교대(swap). 기기별로 기억 */
const ROT_FILTER_KEY = "hanpit.rotationFilter";
let rotFilter = loadRotFilter();

function loadRotFilter() {
  try {
    const v = JSON.parse(localStorage.getItem(ROT_FILTER_KEY) || "null");
    if (v && typeof v === "object") return { fill: v.fill !== false, swap: v.swap !== false, rotation: v.rotation === true };
  } catch {
    /* ignore */
  }
  return { fill: true, swap: true, rotation: false };
}

function saveRotFilter() {
  try {
    localStorage.setItem(ROT_FILTER_KEY, JSON.stringify(rotFilter));
  } catch {
    /* ignore */
  }
}

/** 켜져 있는 로테이션 체인이 하나라도 있는지 */
function hasActiveRotationChains() {
  const cfg = getRotationConfig();
  if (!cfg.enabled) return false;
  return Object.values(cfg.chains || {}).some(
    (c) => c && c.enabled !== false && c.blocked !== true && Array.isArray(c.seatIds) && c.seatIds.length > 1
  );
}

/** 지금 상태로 추천 목록 계산 — [{ seat, waiting, kind: "fill"|"swap", seatedMs, waitMs }] */
export function computeRotationSuggestions(nowMs = Date.now(), { fill = true, swap = true, rotation = false } = {}) {
  const seats = Array.isArray(GL.globalSeats) ? GL.globalSeats : [];
  const pendingWids = new Set(
    [...GL.pendingSeatAssignments.values()].map((p) => String(p?.waiting?.id || "").trim()).filter(Boolean)
  );

  const { normal } = partitionWaitingForMobileDisplay(getCurrentTournamentWaiting());
  const waiting = normal.filter((w) => {
    const wid = String(w?.id || "").trim();
    if (!wid || pendingWids.has(wid)) return false;
    if (getRemoteStagedForWaiting(wid).length) return false;
    return !isPersonInPostSwapGrace(seats, { uid: w.uid, name: w.name });
  });

  const blocked = getBlockedSeatIds(); // 블락된 체인 테이블 — 지금 안 쓰는 자리
  const usable = seats.filter((s) => {
    const sid = String(s?.seatId || "").trim();
    if (!sid) return false;
    if (blocked.has(sid)) return false;
    if (GL.pendingSeatAssignments.has(sid)) return false;
    if (getRemoteStagedForSeat(sid).length) return false;
    if (!isEmptyPerson(String(s?.incomingPerson || "").trim())) return false; // 이미 교대 예정
    if (seatAlertKind(s)) return false; // 비상/Break 표시 중인 좌석은 사람이 판단
    return true;
  });

  const seatedMsOf = (s) => nowMs - (getGlobalSeatSeatedAtMs(s) || nowMs);
  const isSeated = (s) => !isEmptyPerson(String(s?.person || "").trim());

  const rotationActive = hasActiveRotationChains();
  const rotationMode = rotation && rotationActive;

  // 빈 Seat 채우기 (새 스탠바이)
  //  - 기본: 체인 안이든 밖이든 빈 Seat 에 바로
  //  - 로테이션 체크 시: 비어 있는 ▶ 시작 Seat 에만 (체인 중간·체인 밖 빈 자리는 건드리지 않는다)
  const empty = usable
    .filter((s) => !isSeated(s))
    .filter((s) => !rotationMode || findActiveChainForSeat(String(s.seatId || "").trim())?.index === 0)
    .sort((a, b) => String(a.label ?? a.no ?? "").localeCompare(String(b.label ?? b.no ?? ""), "ko", { numeric: true }))
    .map((s) => ({ s, seatedMs: 0, plan: null }));

  // 교대
  //  - 기본: 오래 앉은 Seat 순 (체인 무관, 예전 그대로)
  //  - 로테이션 체크 시: 로테이션 체인의 ▶ 시작 Seat 에서만 교대 (밀어내기로 체인 전체가 돈다)
  const longSeated = usable
    .filter(isSeated)
    .filter((s) => !rotationMode || findActiveChainForSeat(String(s.seatId || "").trim())?.index === 0)
    .map((s) => {
      const plan = rotationMode ? planChainForStaging(String(s.seatId || "").trim()) : null;
      // 시작 Seat 끼리의 순서: 이번에 움직이는 사람 중 가장 오래 앉은 시간
      const moved = plan ? plan.moves.map((m) => m.seat).filter(isSeated) : [];
      return { s, seatedMs: Math.max(seatedMsOf(s), ...moved.map(seatedMsOf)), plan };
    })
    .sort((a, b) => b.seatedMs - a.seatedMs);
  const doSwap = rotationMode || swap;

  // 게임 태그 짝짓기
  //  1) 게임 테이블(PLO 등 카드) Seat 먼저 — 그 게임 태그가 있는 대기자 중 오래 기다린 사람
  //  2) 일반 Seat — 태그 없는 대기자 먼저, 모자랄 때만 태그 있는 대기자
  //     → 대기자가 Seat(체인 ▶ 시작 테이블)보다 많으면 남는 사람은 태그 있는 사람이 되어
  //       게임 테이블용으로 대기에 남는다(교대에 넣지 않음)
  //  "태그 있음"은 지금 배치도에 실제로 있는 게임 테이블의 게임 기준(없는 게임 태그는 일반 취급)
  const activeGames = new Set(seats.map((s) => requiredGameForSeat(s)).filter(Boolean));
  const isReserved = (w) => dealerGamesOf(w).some((g) => activeGames.has(g));
  const used = new Set();
  const pick = (seat) => {
    const need = requiredGameForSeat(seat);
    if (need) {
      for (let i = 0; i < waiting.length; i += 1) {
        if (!used.has(i) && dealerGamesOf(waiting[i]).includes(need)) return i;
      }
      return -1;
    }
    for (let i = 0; i < waiting.length; i += 1) {
      if (!used.has(i) && !isReserved(waiting[i])) return i;
    }
    for (let i = 0; i < waiting.length; i += 1) {
      if (!used.has(i)) return i;
    }
    return -1;
  };
  const queue = [
    ...(fill ? empty : []).map((x) => ({ ...x, kind: "fill" })),
    ...(doSwap ? longSeated : []).map((x) => ({ ...x, kind: "swap" }))
  ];
  const gameFirst = [...queue.filter((x) => requiredGameForSeat(x.s)), ...queue.filter((x) => !requiredGameForSeat(x.s))];
  const picked = new Map();
  let skippedForGame = 0;
  for (const x of gameFirst) {
    if (used.size >= waiting.length) break;
    const i = pick(x.s);
    if (i < 0) {
      if (requiredGameForSeat(x.s)) skippedForGame += 1;
      continue;
    }
    used.add(i);
    picked.set(x, waiting[i]);
  }
  // 화면 순서는 예전처럼: 빈 Seat → 교대(오래 앉은 순 / ▶ 시작 Seat 순)
  const out = [];
  for (const x of queue) {
    const w = picked.get(x);
    if (!w) continue;
    out.push({
      seat: x.s,
      waiting: w,
      kind: x.kind,
      seatedMs: x.seatedMs,
      plan: x.plan,
      waitMs: nowMs - getWaitingDisplayStartMs(w),
      game: requiredGameForSeat(x.s)
    });
  }
  const reservedLeft = waiting.filter((w, i) => !used.has(i) && isReserved(w)).length;
  return {
    suggestions: out,
    waitingCount: waiting.length,
    longSeatedCount: longSeated.length,
    emptyCount: empty.length,
    skippedForGame,
    reservedLeft,
    rotationActive,
    rotationMode
  };
}

let lastSuggestions = [];

function rotationFilterHtml() {
  const active = hasActiveRotationChains();
  const rotOn = rotFilter.rotation && active;
  return `
    <div class="gl-rot-filter" role="group" aria-label="추천 종류">
      <label class="gl-rot-filter__opt"><input type="checkbox" data-rot-filter="fill" ${rotFilter.fill ? "checked" : ""} />빈 Seat 채우기</label>
      <label class="gl-rot-filter__opt ${rotOn ? "is-disabled" : ""}"><input type="checkbox" data-rot-filter="swap" ${rotFilter.swap && !rotOn ? "checked" : ""} ${rotOn ? "disabled" : ""} />오래 앉은 Seat 교대</label>
      <label class="gl-rot-filter__opt gl-rot-filter__opt--rotation ${active ? "" : "is-disabled"}" title="${active ? "로테이션 체인의 ▶ 시작 Seat 에서만 교대" : "로테이션 설정에서 체인을 켜야 쓸 수 있습니다"}"><input type="checkbox" data-rot-filter="rotation" ${rotOn ? "checked" : ""} ${active ? "" : "disabled"} />▶ 로테이션 시작 Seat</label>
    </div>`;
}

function rotationBodyHtml() {
  const { suggestions, waitingCount, rotationMode, skippedForGame, reservedLeft } = computeRotationSuggestions(Date.now(), rotFilter);
  const gameNotes = [];
  if (skippedForGame) gameNotes.push(`게임 태그가 맞는 대기자가 없어 게임 테이블 ${skippedForGame}석은 추천에서 뺐어요.`);
  if (reservedLeft) gameNotes.push(`게임 태그 딜러 ${reservedLeft}명은 게임 테이블용으로 대기에 남겨 뒀어요.`);
  const gameNote = gameNotes.length
    ? `<p class="gl-rot-game-note">${gameNotes.map(escapeHtml).join("<br />")}</p>`
    : "";
  const swapOn = rotationMode || rotFilter.swap;
  lastSuggestions = suggestions;
  if (!suggestions.length) {
    let why;
    if (!rotFilter.fill && !swapOn) why = "추천 종류를 하나 이상 선택하세요.";
    else if (!waitingCount) why = "배치할 수 있는 대기자가 없습니다. (BLOCK·임시 배치된 사람 제외)";
    else if (!swapOn) why = rotationMode ? "비어 있는 ▶ 시작 Seat 이 없습니다." : "빈 Seat 이 없습니다.";
    else if (!rotFilter.fill) why = rotationMode ? "교대할 수 있는 ▶ 시작 Seat 이 없습니다." : "교대할 수 있는 착석 Seat 이 없습니다.";
    else why = rotationMode ? "비어 있는 ▶ 시작 Seat 도, 교대할 수 있는 ▶ 시작 Seat 도 없습니다." : "빈 Seat 도, 교대할 수 있는 착석 Seat 도 없습니다.";
    return `${rotationFilterHtml()}${gameNote}<p class="gl-insight-empty">${escapeHtml(why)}</p>`;
  }
  const timeTone = (ms) => (ms >= 60 * MIN ? "is-long" : ms >= 30 * MIN ? "is-mid" : "");
  const rowHtml = (x, i) => {
    const s = x.seat;
    const cur = String(s.person || "").trim();
    const seatNo = seatCanvasDigitsOnly(s?.label, s?.no) || String(s?.label ?? s?.no ?? "").trim() || "-";
    const out =
      x.kind === "fill"
        ? `<span class="gl-rot-out is-empty"><span class="gl-rot-name">빈 자리</span></span>`
        : `<span class="gl-rot-out"><span class="gl-rot-name">${escapeHtml(cur)}</span><span class="gl-rot-time ${timeTone(x.seatedMs)}">${escapeHtml(fmtShort(x.seatedMs))}</span></span>`;
    const chain = x.plan
      ? `<span class="gl-rot-chain"><span class="gl-rot-chain__tag">▶ 로테이션${x.plan.chainName ? ` · ${escapeHtml(x.plan.chainName)}` : ""}</span><span class="gl-rot-chain__moves">${escapeHtml(describeChainPlan(x.plan))}</span></span>`
      : "";
    return `
        <label class="gl-rot-row">
          <input type="checkbox" class="gl-rot-check" data-rot-idx="${i}" checked />
          <span class="gl-rot-seat"><small>SEAT</small>${escapeHtml(seatNo)}${x.game ? `<em class="gl-game-chip">${escapeHtml(x.game)}</em>` : ""}</span>
          ${out}
          <span class="gl-rot-go" aria-hidden="true">→</span>
          <span class="gl-rot-in"><span class="gl-rot-name">${escapeHtml(String(x.waiting.name || x.waiting.uid || "-"))}</span><span class="gl-rot-wait">대기 ${escapeHtml(fmtShort(x.waitMs))}</span></span>
          ${chain}
        </label>`;
  };
  const indexed = suggestions.map((x, i) => ({ x, i }));
  const section = (title, items, tone) =>
    items.length
      ? `<section class="gl-rot-section ${tone}">
          <div class="gl-rot-section__head"><span>${escapeHtml(title)}</span><b>${items.length}</b></div>
          <div class="gl-rot-list">${items.map(({ x, i }) => rowHtml(x, i)).join("")}</div>
        </section>`
      : "";
  const swapTitle = rotationMode ? "▶ 로테이션 시작 Seat 교대" : "오래 앉은 순 교대";
  const swapHow = rotationMode ? "로테이션 ▶ 시작 Seat" : "오래 앉은 순";
  const fillHow = rotationMode ? "빈 ▶ 시작 Seat" : "빈 Seat";
  const how = rotFilter.fill && swapOn ? `${fillHow} → ${swapHow}` : rotFilter.fill ? fillHow : swapHow;
  return `
    ${rotationFilterHtml()}
    <div class="gl-rot-summary">
      <label class="gl-rot-all"><input type="checkbox" class="gl-rot-check" data-rot-all checked />전체 선택</label>
      <span class="gl-rot-summary__meta">${escapeHtml(how)} · 오래 기다린 대기자부터 · 저장은 배치확인에서</span>
    </div>
    ${gameNote}
    ${section(rotationMode ? "빈 ▶ 시작 Seat 채우기" : "빈 Seat 채우기", indexed.filter(({ x }) => x.kind === "fill"), "is-fill")}
    ${section(swapTitle, indexed.filter(({ x }) => x.kind !== "fill"), rotationMode ? "is-rotation" : "is-swap")}`;
}

function rotationFootHtml() {
  const n = lastSuggestions.length;
  return `
    <button type="button" class="pill-inline" data-insight-close>닫기</button>
    <button type="button" class="pill-inline primary" id="glRotApplyBtn" ${n ? "" : "disabled"}>선택 임시 배치 (${n})</button>`;
}

export function openRotationSuggestModal() {
  if (!canManageGlobalLayoutOps()) return;
  const body = rotationBodyHtml();
  openModal("rotation", "교대 추천", body, rotationFootHtml());
}

function updateRotationApplyCount() {
  if (!modalEl || modalKind !== "rotation") return;
  const n = modalEl.querySelectorAll("input[data-rot-idx]:checked").length;
  const total = modalEl.querySelectorAll("input[data-rot-idx]").length;
  const all = modalEl.querySelector("input[data-rot-all]");
  if (all) {
    all.checked = n > 0 && n === total;
    all.indeterminate = n > 0 && n < total;
  }
  const btn = modalEl.querySelector("#glRotApplyBtn");
  if (btn) {
    btn.textContent = `선택 임시 배치 (${n})`;
    btn.disabled = n === 0;
  }
}

function applyRotationSelection() {
  if (!modalEl) return;
  const idxs = [...modalEl.querySelectorAll("input[data-rot-idx]:checked")]
    .map((el) => Number(el.getAttribute("data-rot-idx")))
    .filter((i) => Number.isInteger(i) && lastSuggestions[i]);
  let staged = 0;
  for (const i of idxs) {
    const { seat, waiting } = lastSuggestions[i];
    if (stagePendingSeatAssignment(String(seat.seatId || "").trim(), waiting)) staged += 1;
  }
  closeModal();
  if (staged) {
    renderSeats(GL.globalSeats);
    renderWaiting(getCurrentTournamentWaiting());
    showToast(`${staged}건 임시 배치했습니다. 배치확인을 눌러 저장하세요.`);
  }
}

/* ---------------- 2) 오늘 근무 요약 ---------------- */

/** 운영일 시작(06:00 KST) ms — 06시 전이면 전날 06시 */
export function operationalDayStartMs(nowMs = Date.now()) {
  const KST = 9 * 60 * MIN; // Asia/Seoul — 서머타임 없음
  const local = new Date(nowMs + KST);
  let start = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), OP_DAY_START_HOUR) - KST;
  if (start > nowMs) start -= 24 * 60 * MIN;
  return start;
}

export function computeWorkSummary(nowMs = Date.now()) {
  const dayStart = operationalDayStartMs(nowMs);
  const seats = Array.isArray(GL.globalSeats) ? GL.globalSeats : [];
  const people = new Map();
  /** 리포트(엑셀) "배치 상세"용 — 사람·Seat·구간 단위 */
  const sessionRows = [];

  const touch = ({ uid, name }) => {
    const key = personKey({ uid, name });
    if (!people.has(key)) {
      people.set(key, {
        key,
        name: String(name || "").trim() || "-",
        totalMs: 0,
        sessions: 0,
        longestMs: 0,
        spans: [],
        lastLeftAt: 0,
        status: "",
        statusMs: 0,
        statusSort: 2
      });
    }
    const p = people.get(key);
    if (name && p.name === "-") p.name = String(name).trim();
    return p;
  };

  const addSession = (p, from, to, detail = {}) => {
    const a = Math.max(Number(from) || 0, dayStart);
    const b = Math.min(Number(to) || 0, nowMs);
    if (!(b > a)) return;
    p.sessions += 1;
    p.spans.push([a, b]);
    sessionRows.push({ name: p.name, seat: detail.seat || "", from: a, to: b, ms: b - a, reason: detail.reason || "" });
  };

  // 같은 기록이 살아 있는 Seat 과 보관소(삭제 후 같은 라벨로 다시 만든 Seat)에 둘 다 있을 수 있어 한 번만 센다
  const seenEntries = new Set();
  const addHistory = (history, seatName) => {
    for (const h of history) {
      if (!h || isEmptyPerson(String(h.person || "").trim())) continue;
      const leftAt = toMillis(h.leftAt);
      if (!leftAt || leftAt < dayStart) continue;
      const seatedAt = toMillis(h.seatedAt) || leftAt;
      const k = `${String(h.personUid || "").trim() || String(h.person).trim()}|${Math.round(seatedAt / 1000)}|${Math.round(leftAt / 1000)}`;
      if (seenEntries.has(k)) continue;
      seenEntries.add(k);
      const p = touch({ uid: h.personUid, name: h.person });
      addSession(p, seatedAt, leftAt, { seat: seatName, reason: seatHistoryReasonLabel(h.reason) });
      p.lastLeftAt = Math.max(p.lastLeftAt, leftAt);
    }
  };
  for (const s of seats) {
    addHistory(Array.isArray(s?.seatHistory) ? s.seatHistory : [], seatLabel(s));
  }
  if (archivedFor === `${GL.tournamentId}|${dayStart}`) {
    for (const a of archivedSeats) addHistory(a.seatHistory, `${a.label || "-"} (삭제)`);
  }
  for (const s of seats) {
    const person = String(s?.person || "").trim();
    if (!isEmptyPerson(person)) {
      const p = touch({ uid: s.personUid, name: person });
      const seatedAt = getGlobalSeatSeatedAtMs(s) || nowMs;
      addSession(p, seatedAt, nowMs, { seat: seatLabel(s), reason: "근무 중" });
      p.status = `${seatLabel(s)} 근무`;
      p.statusMs = nowMs - seatedAt;
      p.statusSort = 0;
    }
  }

  for (const w of getCurrentTournamentWaiting()) {
    const p = touch({ uid: w.uid, name: w.name });
    if (p.statusSort === 0) continue;
    p.status = "대기";
    p.statusMs = nowMs - getWaitingDisplayStartMs(w);
    p.statusSort = 1;
  }

  // 근무 시간은 구간을 합친 뒤 계산 — 배치 10분 안에 다른 Seat 으로 옮기면 새 Seat 착석 시각이
  // 처음 시각을 이어받아 두 구간이 겹친다(같은 시간을 두 번 세지 않게). 1분 안쪽 틈은 연속으로 본다.
  for (const p of people.values()) {
    const spans = p.spans.sort((x, y) => x[0] - y[0]);
    let total = 0;
    let longest = 0;
    let cur = null;
    for (const [a, b] of spans) {
      if (cur && a <= cur[1] + MIN) {
        if (b > cur[1]) {
          total += b - Math.max(a, cur[1]);
          cur[1] = b;
        }
      } else {
        total += b - a;
        cur = [a, b];
      }
      longest = Math.max(longest, cur[1] - cur[0]);
    }
    p.totalMs = total;
    p.longestMs = longest;
    delete p.spans;
  }

  const list = [...people.values()];
  list.sort((a, b) => b.totalMs - a.totalMs || a.name.localeCompare(b.name, "ko"));
  // 평균은 오늘 한 번이라도 근무한 사람 기준 — 막 출근한 0분 인원이 평균을 끌어내려 "많음"이 남발되지 않게
  const worked = list.filter((p) => p.totalMs > 0);
  const avgMs = worked.length ? worked.reduce((acc, p) => acc + p.totalMs, 0) / worked.length : 0;
  sessionRows.sort((x, y) => x.from - y.from || x.name.localeCompare(y.name, "ko"));
  return { list, dayStart, avgMs, sessionRows };
}

let summarySort = "total";

function summaryBodyHtml() {
  const nowMs = Date.now();
  const { list, dayStart, avgMs } = computeWorkSummary(nowMs);
  if (!list.length) return `<p class="gl-insight-empty">오늘 근무 기록이 없습니다.</p>`;
  const sorted = [...list];
  if (summarySort === "sessions") sorted.sort((a, b) => b.sessions - a.sessions || b.totalMs - a.totalMs);
  else if (summarySort === "name") sorted.sort((a, b) => a.name.localeCompare(b.name, "ko"));
  else if (summarySort === "status") sorted.sort((a, b) => a.statusSort - b.statusSort || b.statusMs - a.statusMs);
  const maxMs = Math.max(...list.map((p) => p.totalMs), 1);
  const startLabel = new Intl.DateTimeFormat("ko-KR", {
    timeZone: "Asia/Seoul",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).format(new Date(dayStart));
  const rows = sorted
    .map((p) => {
      const pct = Math.round((p.totalMs / maxMs) * 100);
      const heavy = avgMs > 0 && p.totalMs > avgMs * 1.3 && p.totalMs - avgMs > 30 * MIN;
      const statusCls = p.statusSort === 0 ? "is-seated" : p.statusSort === 1 ? "is-waiting" : "is-off";
      const statusText = p.status
        ? `${escapeHtml(p.status)} <span class="gl-ws-status-time">${escapeHtml(fmtShort(p.statusMs))}</span>`
        : "—";
      return `
        <tr class="${heavy ? "is-heavy" : ""}">
          <td class="gl-ws-name">${escapeHtml(p.name)}${heavy ? ` <span class="gl-ws-flag" title="평균보다 많이 근무">많음</span>` : ""}</td>
          <td class="gl-ws-total">
            <span class="gl-ws-bar"><span style="width:${pct}%"></span></span>
            <span class="gl-ws-num">${escapeHtml(fmtShort(p.totalMs))}</span>
          </td>
          <td class="gl-ws-n">${p.sessions}</td>
          <td class="gl-ws-n">${escapeHtml(p.longestMs ? fmtShort(p.longestMs) : "—")}</td>
          <td class="gl-ws-status ${statusCls}">${statusText}</td>
        </tr>`;
    })
    .join("");
  const th = (key, label) =>
    `<th><button type="button" class="gl-ws-sort ${summarySort === key ? "is-active" : ""}" data-ws-sort="${key}">${label}</button></th>`;
  return `
    <p class="gl-insight-hint">${escapeHtml(startLabel)} (운영일 시작)부터 · ${list.length}명 · 평균 ${escapeHtml(fmtShort(avgMs))} · 좌석 이력 기준 대략치(좌석당 최근 40건, 삭제된 Seat 포함)</p>
    <div class="gl-ws-wrap">
      <table class="gl-ws-table">
        <thead><tr>${th("name", "이름")}${th("total", "오늘 근무")}${th("sessions", "배치")}<th>최장 연속</th>${th("status", "지금")}</tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

export function openWorkSummaryModal() {
  if (!canManageGlobalLayoutOps()) return;
  openModal(
    "summary",
    "오늘 근무 요약",
    summaryBodyHtml(),
    `<button type="button" class="pill-inline" id="glWsExportBtn" title="요약 + 배치 상세 두 시트">엑셀 내보내기</button>
     <button type="button" class="pill-inline" data-insight-close>닫기</button>`
  );
  // 삭제된 Seat 이력을 읽어 오면 한 번 더 그린다
  void refreshArchivedSeats().then(() => {
    if (modalKind === "summary" && modalEl) setModalBody(summaryBodyHtml());
  });
  // 열려 있는 동안 1분마다 갱신 (스크롤 위치 유지)
  tickTimer = window.setInterval(async () => {
    if (modalKind !== "summary" || !modalEl) return;
    await refreshArchivedSeats();
    if (modalKind !== "summary" || !modalEl) return;
    const wrap = modalEl.querySelector(".gl-ws-wrap");
    const top = wrap?.scrollTop || 0;
    setModalBody(summaryBodyHtml());
    const next = modalEl.querySelector(".gl-ws-wrap");
    if (next) next.scrollTop = top;
  }, MIN);
}

/* ---------------- 이벤트 ---------------- */

function onModalClick(e) {
  const el = e.target instanceof Element ? e.target : null;
  if (!el) return;
  if (el.closest("[data-insight-close]")) {
    closeModal();
    return;
  }
  const exportBtn = el.closest("#glWsExportBtn");
  if (exportBtn) {
    exportBtn.disabled = true;
    void exportWorkReport()
      .catch((err) => {
        console.error("exportWorkReport:", err);
        alert("엑셀 내보내기에 실패했습니다.");
      })
      .finally(() => {
        exportBtn.disabled = false;
      });
    return;
  }
  if (el.closest("#glRotApplyBtn")) {
    applyRotationSelection();
    return;
  }
  const sortBtn = el.closest("[data-ws-sort]");
  if (sortBtn) {
    summarySort = String(sortBtn.getAttribute("data-ws-sort") || "total");
    setModalBody(summaryBodyHtml());
  }
}

function onModalChange(e) {
  const el = e.target instanceof Element ? e.target : null;
  if (!el) return;
  if (el.matches("input[data-rot-idx]")) {
    updateRotationApplyCount();
    return;
  }
  if (el.matches("input[data-rot-all]")) {
    modalEl?.querySelectorAll("input[data-rot-idx]").forEach((cb) => (cb.checked = el.checked));
    updateRotationApplyCount();
    return;
  }
  const kind = el.matches("input[data-rot-filter]") ? el.getAttribute("data-rot-filter") : "";
  if (kind === "fill" || kind === "swap" || kind === "rotation") {
    rotFilter = { ...rotFilter, [kind]: el.checked };
    saveRotFilter();
    if (modalKind === "rotation") setModalBody(rotationBodyHtml(), rotationFootHtml());
  }
}

/* ---------------- 리포트 내보내기 (엑셀) ---------------- */

const XLSX_CDN = "https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js";
let xlsxPromise = null;

function loadXlsx() {
  if (window.XLSX) return Promise.resolve(window.XLSX);
  if (!xlsxPromise) {
    xlsxPromise = new Promise((resolve, reject) => {
      const el = document.createElement("script");
      el.src = XLSX_CDN;
      el.async = true;
      el.onload = () => (window.XLSX ? resolve(window.XLSX) : reject(new Error("XLSX missing")));
      el.onerror = () => {
        xlsxPromise = null;
        reject(new Error("XLSX load failed"));
      };
      document.head.appendChild(el);
    });
  }
  return xlsxPromise;
}

function fmtKst(ms, withDate = false) {
  if (!ms) return "";
  return new Intl.DateTimeFormat("ko-KR", {
    timeZone: "Asia/Seoul",
    ...(withDate ? { month: "2-digit", day: "2-digit" } : {}),
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).format(new Date(ms));
}

function fmtHm(ms) {
  const totalMin = Math.round(Math.max(0, ms) / MIN);
  return `${Math.floor(totalMin / 60)}:${String(totalMin % 60).padStart(2, "0")}`;
}

function dayKeyKst(ms) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
}

function csvCell(v) {
  const t = String(v ?? "");
  return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/** 오늘 근무 리포트 — 엑셀(요약/배치 상세). 라이브러리를 못 불러오면 CSV(상세)로 대신 받는다. */
export async function exportWorkReport() {
  const nowMs = Date.now();
  await refreshArchivedSeats(nowMs);
  const { list, dayStart, sessionRows } = computeWorkSummary(nowMs);
  const day = dayKeyKst(dayStart);
  const base = `HanPit_근무리포트_${day}`;

  const summaryAoa = [
    [`운영일 ${day} 06:00 ~ ${fmtKst(nowMs, true)} 기준 · 좌석 이력 기준(삭제된 Seat 포함) 대략치`],
    [],
    ["이름", "오늘 근무 (h:mm)", "오늘 근무 (분)", "배치 횟수", "최장 연속 (분)", "지금 상태"],
    ...list.map((p) => [
      p.name,
      fmtHm(p.totalMs),
      Math.round(p.totalMs / MIN),
      p.sessions,
      Math.round(p.longestMs / MIN),
      p.status ? `${p.status} (${fmtShort(p.statusMs)})` : ""
    ])
  ];
  const detailAoa = [
    ["이름", "SEAT", "시작", "종료", "근무 (분)", "구분"],
    ...sessionRows.map((r) => [r.name, r.seat, fmtKst(r.from, true), fmtKst(r.to, true), Math.round(r.ms / MIN), r.reason])
  ];

  try {
    const XLSX = await loadXlsx();
    const wb = XLSX.utils.book_new();
    const ws1 = XLSX.utils.aoa_to_sheet(summaryAoa);
    ws1["!cols"] = [{ wch: 14 }, { wch: 16 }, { wch: 14 }, { wch: 10 }, { wch: 14 }, { wch: 26 }];
    const ws2 = XLSX.utils.aoa_to_sheet(detailAoa);
    ws2["!cols"] = [{ wch: 14 }, { wch: 10 }, { wch: 14 }, { wch: 14 }, { wch: 10 }, { wch: 10 }];
    XLSX.utils.book_append_sheet(wb, ws1, "요약");
    XLSX.utils.book_append_sheet(wb, ws2, "배치 상세");
    XLSX.writeFile(wb, `${base}.xlsx`);
    showToast("엑셀 파일을 내려받았습니다.");
  } catch (err) {
    console.warn("xlsx unavailable, falling back to CSV:", err?.message || err);
    const csv = "\ufeff" + [...summaryAoa.slice(2), [], ...detailAoa].map((row) => row.map(csvCell).join(",")).join("\r\n");
    downloadBlob(new Blob([csv], { type: "text/csv;charset=utf-8" }), `${base}.csv`);
    showToast("엑셀 라이브러리를 불러오지 못해 CSV로 내려받았습니다.", { tone: "warn" });
  }
}
