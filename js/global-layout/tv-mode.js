/**
 * TV 모드 — 딜러 대기실 모니터용 읽기 전용 전체 화면.
 *
 * - 열기: 대기 패널 [TV] 버튼, 또는 주소에 ?tv=1 (TV 기기를 그 주소로 켜 두면 바로 TV 화면)
 * - 보여주는 것: 시계 · 근무/빈 Seat/대기 인원 · "다음 교대"(공개된 교대만) · 대기 순서
 * - TV 는 누구나 보는 화면이라, 로그인한 계정이 관리자여도 근무자 화면과 같은 공개 규칙을 쓴다:
 *   교대는 공개 시점(REVEAL, 배정 후 5분)부터, BLOCK·임시 배치(배치확인 전)는 보이지 않는다.
 * - 데이터는 이 페이지가 이미 실시간 구독 중인 GL 상태를 1초마다 다시 그린다(추가 읽기 없음).
 * - 나가기: Esc 또는 오른쪽 위 ✕ (마우스를 움직이면 나타남)
 */
import { GL } from "./state.js";
import { escapeHtml, isEmptyPerson, seatCanvasDigitsOnly, getGlobalSeatSeatedAtMs, isPersonInPostSwapGrace, toMillis } from "./utils.js";
import { getCurrentTournamentWaiting, getCurrentTournamentPreShift, partitionWaitingForMobileDisplay, getWaitingDisplayStartMs } from "./waiting.js";
import { SEAT_SWAP_REVEAL_DELAY_MS, SEAT_SWAP_SETTLE_MS } from "../shared/seat-notification-push.js";
import { chainLetters, getBlockedSeatIds, getRotationConfig, listChainPreviews } from "./rotation-chain.js";
import { getDisplaySettings, onDisplaySettingsChange, setDisplaySetting } from "./display-settings.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import { layoutIsMobile } from "../layout/layout-main-route-env.js";
import { topicTextForLang } from "../shared/topic-i18n.js";
import { holdAlertAudioSession, playIosMediaBeep } from "../shared/alert-audio-session.js";

/** 즉시확인한 교대를 "다음 교대" 맨 위에 "지금"으로 남겨 두는 시간 (평소 교대가 끝난 건 계속 숨김) */
const INSTANT_SHOW_MS = 5 * 60 * 1000;

const MIN = 60 * 1000;
let root = null;
let timer = 0;
let hideChromeTimer = 0;
let wakeLock = null;

/** 지금 로그인한 근무자 — TV 목록에서 본인 이름을 강조 */
function myUid() {
  return String(GL.currentUser?.uid || "").trim();
}
function isMeUid(uid) {
  const me = myUid();
  return Boolean(me) && String(uid || "").trim() === me;
}

function seatLabel(s) {
  return `SEAT ${seatCanvasDigitsOnly(s?.label, s?.no)}`;
}

function fmtMinSec(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function fmtWait(ms) {
  const m = Math.floor(Math.max(0, ms) / MIN);
  if (m < 60) return `${m}분`;
  return `${Math.floor(m / 60)}시간 ${m % 60}분`;
}

function clockText(now) {
  return new Intl.DateTimeFormat("ko-KR", {
    timeZone: "Asia/Seoul",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).format(new Date(now));
}

/** 공개된(REVEAL 지난) 교대/새 배치 — 교대 완료까지 남은 시간 순 */
function computeUpcoming(seats, now) {
  const out = [];
  // 관리자가 "바로 보이기"를 켜면 공개 5분을 기다리지 않는다
  const { tvInstant } = getDisplaySettings();
  const revealMs = tvInstant ? 0 : SEAT_SWAP_REVEAL_DELAY_MS;
  // 밀어내기 교대 — 체인 구간 하나를 한 줄로: "시작 이름 ▶ 99 › 88 › 100 › ☕ 휴식 딜러"
  const chainPreviews = listChainPreviews({ includePending: false });
  const chainHeads = new Set(chainPreviews.map((p) => p.headSeatId));
  const letters = chainLetters(getRotationConfig().chains);
  for (const p of chainPreviews) {
    const elapsed = now - p.incomingAt;
    if (!p.incomingAt || elapsed < revealMs || elapsed >= SEAT_SWAP_SETTLE_MS) continue;
    const head = seats.find((x) => String(x?.seatId || "") === p.headSeatId);
    if (!head) continue;
    out.push({
      isChain: true,
      letter: letters[String(head.rotationChain?.chainId || "")] || "",
      start: String(head.incomingPerson || "").trim(),
      mine: isMeUid(head.incomingPersonUid) || p.moves.some((m) => isMeUid(m.uid)),
      seatNos: [head, ...p.moves.map((m) => m.seat)].map((x) => seatCanvasDigitsOnly(x?.label, x?.no)),
      rest: p.rest?.name || "",
      remainMs: Math.max(0, p.incomingAt + SEAT_SWAP_SETTLE_MS - now)
    });
  }
  // 체인 즉시확인 — 머리 Seat 의 instantChain 기록으로 5분 동안 체인 한 줄("지금")
  for (const s of seats) {
    const ic = freshInstantChain(s, now);
    if (!ic) continue;
    const seatNos = ic.seatIds
      .map((sid) => seats.find((x) => String(x?.seatId || "") === sid))
      .filter(Boolean)
      .map((x) => seatCanvasDigitsOnly(x?.label, x?.no));
    if (!seatNos.length) continue;
    out.push({
      isChain: true,
      instant: true,
      key: `chain|${String(s.seatId || "")}|${ic.at}`,
      letter: letters[ic.chainId] || "",
      start: ic.start,
      mine: isMeUid(s.personUid) || ic.seatIds.some((sid) => isMeUid(seats.find((x) => String(x?.seatId || "") === sid)?.personUid)),
      seatNos,
      rest: ic.rest,
      remainMs: -(INSTANT_SHOW_MS - (now - ic.at))
    });
  }
  for (const s of seats) {
    if (s?.instantConfirm === true) {
      // 즉시확인으로 방금 바뀐 자리 — 5분 동안 맨 위에 "지금"으로. 서버 확정(평소 교대)으로 끝난 자리는 숨김.
      const at = freshInstantConfirmAt(s, now);
      if (!at) continue;
      const person = String(s.person || "").trim();
      const hist = Array.isArray(s.seatHistory) ? s.seatHistory : [];
      const last = hist[hist.length - 1];
      const prev = last && Math.abs(toMillis(last.leftAt) - at) < 5000 ? String(last.person || "").trim() : "";
      out.push({
        seat: seatLabel(s),
        next: person,
        prev,
        instant: true,
        key: `${String(s.seatId || "")}|${at}`,
        mine: isMeUid(s.personUid),
        // 음수 → 맨 위, 최근 것이 더 위
        remainMs: -(INSTANT_SHOW_MS - (now - at))
      });
      continue;
    }
    if (chainHeads.has(String(s?.seatId || ""))) continue; // 위에서 체인 한 줄로 보여줌
    const incoming = String(s?.incomingPerson || "").trim();
    if (!isEmptyPerson(incoming)) {
      const at = toMillis(s.incomingAt);
      const elapsed = now - at;
      if (!at || elapsed < revealMs || elapsed >= SEAT_SWAP_SETTLE_MS) continue;
      out.push({
        seat: seatLabel(s),
        next: incoming,
        mine: isMeUid(s.incomingPersonUid),
        prev: String(s.person || "").trim(),
        remainMs: at + SEAT_SWAP_SETTLE_MS - now
      });
      continue;
    }
    // 빈 Seat 에 새로 배치(교대 아님) — 공개 후 정착 전까지 "착석"으로 보여준다
    const person = String(s?.person || "").trim();
    if (isEmptyPerson(person) || !isEmptyPerson(String(s?.previousPerson || "").trim())) continue;
    const seatedAt = getGlobalSeatSeatedAtMs(s);
    const elapsed = now - seatedAt;
    if (!seatedAt || elapsed < revealMs || elapsed >= SEAT_SWAP_SETTLE_MS) continue;
    out.push({ seat: seatLabel(s), next: person, prev: "", mine: isMeUid(s.personUid), remainMs: seatedAt + SEAT_SWAP_SETTLE_MS - now });
  }
  return out.sort((a, b) => a.remainMs - b.remainMs);
}

/** 즉시확인 시각(5분 안이면) — instantConfirmAt 이 seatedAt 과 같을 때만(뒤이은 서버 확정·재배치와 구분) */
function freshInstantConfirmAt(s, now) {
  const at = Number(s?.instantConfirmAt) || 0;
  if (!at || isEmptyPerson(String(s?.person || "").trim())) return 0;
  if (Math.abs(getGlobalSeatSeatedAtMs(s) - at) > 5000) return 0;
  const ago = now - at;
  return ago >= -5000 && ago < INSTANT_SHOW_MS ? at : 0;
}

/** 체인 즉시확인 기록(5분 안이면) — 머리 Seat 이 그 뒤 다시 바뀌었으면(seatedAt 불일치) 무시 */
function freshInstantChain(s, now) {
  const ic = s?.instantChain;
  const at = Number(ic?.at) || 0;
  if (!at || !Array.isArray(ic.seatIds) || !ic.seatIds.length) return null;
  if (Math.abs(getGlobalSeatSeatedAtMs(s) - at) > 5000) return null;
  const ago = now - at;
  if (ago < -5000 || ago >= INSTANT_SHOW_MS) return null;
  return {
    at,
    chainId: String(ic.chainId || ""),
    start: String(ic.start || "").trim(),
    seatIds: ic.seatIds.map((x) => String(x || "")).filter(Boolean),
    rest: String(ic.rest || "").trim()
  };
}

/** 새 즉시확인 교대가 TV 에 뜨면 알림음 + 진동 (TV 를 연 직후 이미 있던 줄은 울리지 않음) */
let seenInstantKeys = null;
let cueCtx = null;
function cueNewInstantRows(upcoming) {
  const keys = upcoming.filter((u) => u.instant).map((u) => u.key);
  if (!seenInstantKeys) {
    seenInstantKeys = new Set(keys);
    return;
  }
  const fresh = keys.filter((k) => !seenInstantKeys.has(k));
  keys.forEach((k) => seenInstantKeys.add(k));
  if (seenInstantKeys.size > 200) seenInstantKeys = new Set(keys);
  if (fresh.length) playTvCue();
}
function playTvCue() {
  try {
    navigator.vibrate?.([200, 100, 200, 100, 200]);
  } catch {
    /* noop */
  }
  if (playIosMediaBeep("seat")) return;
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    holdAlertAudioSession();
    if (!cueCtx) cueCtx = new AC();
    if (cueCtx.state === "suspended") cueCtx.resume().catch(() => {});
    const start = cueCtx.currentTime;
    for (let i = 0; i < 3; i++) {
      const t = start + i * 0.3;
      const gain = cueCtx.createGain();
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.linearRampToValueAtTime(0.9, t + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.26);
      gain.connect(cueCtx.destination);
      const osc = cueCtx.createOscillator();
      osc.type = "square";
      osc.frequency.setValueAtTime(3000, t);
      osc.connect(gain);
      osc.start(t);
      osc.stop(t + 0.28);
    }
  } catch {
    /* noop */
  }
}

function chainRowHtml(u) {
  const flow = u.seatNos.map((n) => `<span class="gl-tv-chain__seat">${escapeHtml(n)}</span>`).join('<i class="gl-tv-chain__sep">›</i>');
  return `
        <li class="gl-tv-up gl-tv-up--chain ${u.instant ? "is-now" : ""} ${u.mine ? "is-me" : ""}">
          ${u.letter ? `<span class="gl-tv-chain__letter">${escapeHtml(u.letter)}</span>` : ""}
          <span class="gl-tv-chain__flow">
            <b class="gl-tv-chain__start">${escapeHtml(u.start)}</b><i class="gl-tv-chain__go">▶</i>${flow}${u.rest ? `<i class="gl-tv-chain__sep">›</i><span class="gl-tv-chain__rest">☕ ${escapeHtml(u.rest)}</span>` : ""}
          </span>
          <span class="gl-tv-up__time">${u.instant ? "지금" : escapeHtml(fmtMinSec(u.remainMs))}</span>
        </li>`;
}

/** 상단 공지(TOPIC) — 글이 바뀔 때만 다시 넣는다(매초 넣으면 흐르는 글이 처음부터 다시 시작) */
function renderTopic() {
  const box = root?.querySelector(".gl-tv__topic");
  if (!box) return;
  const text = topicTextForLang(GL.topicText, GL.topicI18n);
  box.hidden = !text;
  if (box.dataset.text === text) return;
  box.dataset.text = text;
  const el = box.querySelector(".gl-tv__topic-text");
  el.textContent = text;
  el.style.animationDuration = `${Math.min(80, Math.max(14, text.length * 0.32))}s`;
}

/**
 * 근무자 본인 상태 — 대기 중이면 "내 순서 N번째", 근무 전이면 "근무 전".
 * (서버 queue-turn.js 가 같은 순서로 2번째 안에 들면 푸시한다)
 */
function myQueueChipHtml(waiting) {
  if (canManageGlobalLayoutOps() || !myUid()) return "";
  const idx = waiting.findIndex((w) => isMeUid(w.uid));
  if (idx >= 0) {
    return `<span class="gl-tv__me ${idx < 2 ? "is-soon" : ""}">내 순서 <b>${idx + 1}</b>번째</span>`;
  }
  if (getCurrentTournamentPreShift().some((w) => isMeUid(w.uid))) {
    return `<span class="gl-tv__me">근무 전</span>`;
  }
  return "";
}

function render() {
  if (!root) return;
  const now = Date.now();
  const seats = Array.isArray(GL.globalSeats) ? GL.globalSeats : [];
  const { normal } = partitionWaitingForMobileDisplay(getCurrentTournamentWaiting());
  const waiting = normal.filter((w) => !isPersonInPostSwapGrace(seats, { uid: w.uid, name: w.name }));
  const occupied = seats.filter((s) => !isEmptyPerson(String(s?.person || "").trim())).length;
  const upcoming = computeUpcoming(seats, now);
  cueNewInstantRows(upcoming);
  const blockedIds = getBlockedSeatIds();

  // 근무자는 나가기(✕) 없음 — 근무자 화면은 TV 화면 하나
  root.classList.toggle("is-worker", !canManageGlobalLayoutOps());
  root.querySelector(".gl-tv__clock").textContent = clockText(now);
  renderTopic();
  root.querySelector(".gl-tv__stats").innerHTML = `
    <span><b>${occupied}</b> 근무</span>
    <span><b>${seats.filter((s) => isEmptyPerson(String(s?.person || "").trim()) && !blockedIds.has(String(s?.seatId || "").trim())).length}</b> 빈 Seat</span>
    <span><b>${waiting.length}</b> 대기</span>${myQueueChipHtml(waiting)}`;

  root.querySelector('[data-tv-count="up"]').textContent = upcoming.length ? String(upcoming.length) : "";
  root.querySelector('[data-tv-count="wait"]').textContent = waiting.length ? String(waiting.length) : "";
  root.querySelector(".gl-tv__upcoming").innerHTML = upcoming.length
    ? upcoming
        .map(
          (u) => u.isChain ? chainRowHtml(u) : `
        <li class="gl-tv-up ${u.instant ? "is-now" : ""} ${u.mine ? "is-me" : ""}">
          <span class="gl-tv-up__seat">${escapeHtml(u.seat)}</span>
          <span class="gl-tv-up__prev ${u.prev ? "" : "is-empty"}">${u.prev ? escapeHtml(u.prev) : "빈 자리"}</span>
          <span class="gl-tv-up__arrow" aria-hidden="true">←</span>
          <b class="gl-tv-up__next">${escapeHtml(u.next)}</b>
          <span class="gl-tv-up__time">${u.instant ? "지금" : escapeHtml(fmtMinSec(u.remainMs))}</span>
        </li>`
        )
        .join("")
    : `<li class="gl-tv-empty">예정된 교대가 없습니다</li>`;

  // 대기 시간은 관리자에게만 — 근무자 화면엔 순서와 이름만
  const showWaitTime = canManageGlobalLayoutOps();
  root.querySelector(".gl-tv__waiting").innerHTML = waiting.length
    ? waiting
        .map(
          (w, i) => `
        <li class="gl-tv-w ${i < 3 ? "is-next" : ""} ${isMeUid(w.uid) ? "is-me" : ""}">
          <span class="gl-tv-w__n">${i + 1}</span>
          <span class="gl-tv-w__name">${escapeHtml(String(w.name || w.uid || "-"))}</span>
          ${showWaitTime ? `<span class="gl-tv-w__time">${escapeHtml(fmtWait(now - getWaitingDisplayStartMs(w)))}</span>` : ""}
        </li>`
        )
        .join("")
    : `<li class="gl-tv-empty">대기자가 없습니다</li>`;

  // 두 칸 너비를 개수에 맞게 나누고(많은 쪽을 넓게), 각 목록을 화면 안에 전부 들어가게 맞춘다
  const upFr = upcoming.length && waiting.length
    ? Math.min(2.6, Math.max(0.6, Math.sqrt(upcoming.length / waiting.length)))
    : upcoming.length
      ? 2.6
      : waiting.length
        ? 0.6
        : 1;
  root.style.setProperty("--tv-split", `minmax(0, ${upFr.toFixed(2)}fr) minmax(0, 1fr)`);
  fitList(root.querySelector(".gl-tv__upcoming"));
  fitList(root.querySelector(".gl-tv__waiting"));
}

/**
 * 목록이 칸 높이를 넘지 않게 — 항목 수가 적으면 크게, 많으면 글자를 줄이고 2~3열로 나눈다.
 * 모든 크기·여백이 em 단위라 글자 크기(scale) 하나로 행 높이까지 같이 줄어든다.
 * 세로 순서(1열 위→아래, 다음 열)로 채워 읽는 순서가 자연스럽다.
 */
const FIT_STEPS = [
  // [열 수, 시작 배율, 최소 배율]
  [1, 1.5, 0.8],
  [2, 1.1, 0.62],
  [3, 0.9, 0.5],
  [4, 0.75, 0.4]
];

/** 칸을 넘치거나, 이름(교대 들어가는 사람·지금 근무자·대기자)이 "…"로 잘리면 넘친 것으로 본다 */
function overflows(el) {
  if (el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1) return true;
  for (const name of el.querySelectorAll(".gl-tv-up__next, .gl-tv-up__prev, .gl-tv-w__name, .gl-tv-chain__flow")) {
    if (name.scrollWidth > name.clientWidth + 1) return true;
  }
  return false;
}

/* 1초마다 다시 그리지만 글자 크기 맞추기(여러 번 재측정)는 목록 내용·칸 크기가 바뀔 때만 —
   근무자 휴대폰은 TV 화면이 기본이라 매초 반복 측정은 배터리·발열 부담이 크다 */
const fitCache = new WeakMap();

function fitList(list) {
  if (!list) return;
  const n = list.children.length;
  const key = `${list.clientWidth}x${list.clientHeight}|${[...list.querySelectorAll(".gl-tv-up__seat, .gl-tv-up__next, .gl-tv-up__prev, .gl-tv-w__name, .gl-tv-chain__flow, .gl-tv-empty")]
    .map((x) => x.textContent)
    .join("\u0001")}|${[...list.querySelectorAll(".gl-tv-up__time, .gl-tv-w__time")].map((x) => x.textContent.length).join(",")}`;
  const cached = fitCache.get(list);
  if (cached && cached.key === key) {
    list.style.setProperty("--cols", cached.cols);
    list.style.setProperty("--rows", cached.rows);
    list.style.fontSize = cached.font;
    return;
  }
  fitListMeasure(list, n);
  fitCache.set(list, {
    key,
    cols: list.style.getPropertyValue("--cols"),
    rows: list.style.getPropertyValue("--rows"),
    font: list.style.fontSize
  });
}

/** 휴대폰 폭 — 글자를 줄이거나 열을 나누지 않고, 한 줄씩 크게 + 목록 안에서 스크롤 */
const PHONE_MQ = typeof window !== "undefined" && window.matchMedia ? window.matchMedia("(max-width: 760px)") : null;

function fitListMeasure(list, n) {
  if (PHONE_MQ?.matches) {
    list.style.setProperty("--cols", "1");
    list.style.setProperty("--rows", String(Math.max(1, n)));
    list.style.fontSize = "1em";
    return;
  }
  const apply = (cols, scale) => {
    list.style.setProperty("--cols", String(cols));
    list.style.setProperty("--rows", String(Math.max(1, Math.ceil(n / cols))));
    list.style.fontSize = `${scale}em`;
  };
  if (!n || list.firstElementChild?.classList.contains("gl-tv-empty")) {
    apply(1, 1);
    return;
  }
  for (const [cols, start, min] of FIT_STEPS) {
    if (cols > 1 && n < cols * 2) continue; // 열을 나눌 만큼 많지 않으면 건너뜀
    for (let scale = start; scale >= min - 1e-9; scale -= 0.05) {
      apply(cols, Number(scale.toFixed(2)));
      if (!overflows(list)) return;
    }
  }
  // 그래도 넘치면 가장 촘촘한 설정으로 둔다
  const [cols, , min] = FIT_STEPS[FIT_STEPS.length - 1];
  apply(cols, min);
}

/** TV 화면 오른쪽 위 관리자 토글 — 바로 보이기 / 모바일 TV */
function renderAdminToggles() {
  const box = root?.querySelector(".gl-tv__admin");
  if (!box) return;
  if (!canManageGlobalLayoutOps()) {
    box.innerHTML = "";
    return;
  }
  const st = getDisplaySettings();
  const btn = (key, label, title) =>
    `<button type="button" class="gl-tv__toggle ${st[key] ? "is-on" : ""}" data-tv-setting="${key}" title="${title}"><i></i>${label}</button>`;
  box.innerHTML =
    btn("tvInstant", "바로 보이기", "배치확인 즉시 다음 교대에 표시");
}

function showChrome() {
  if (!root) return;
  root.classList.add("show-chrome");
  if (hideChromeTimer) clearTimeout(hideChromeTimer);
  hideChromeTimer = window.setTimeout(() => root?.classList.remove("show-chrome"), 2500);
}

function onKeydown(e) {
  // 근무자·휴대폰은 TV 화면만 — PC 관리자(?tv=1 로 연 화면)만 Esc 로 나간다
  if (e.key === "Escape" && root && canManageGlobalLayoutOps() && !layoutIsMobile()) {
    e.stopPropagation();
    closeTvMode();
  }
}

async function requestWakeLock() {
  try {
    if (navigator.wakeLock && document.visibilityState === "visible") {
      wakeLock = await navigator.wakeLock.request("screen");
    }
  } catch {
    wakeLock = null;
  }
}

function onVisibility() {
  if (root && document.visibilityState === "visible") void requestWakeLock();
}

export function isTvModeOpen() {
  return Boolean(root);
}

export function openTvMode() {
  if (root) return;
  root = document.createElement("div");
  root.className = "gl-tv";
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-label", "TV 모드");
  root.innerHTML = `
    <!-- 2026-12-12: 바로 보이기·전체화면·✕ 버튼 없음 — 휴대폰은 근무자·관리자 모두 항상 TV -->
    <header class="gl-tv__head">
      <div class="gl-tv__clock"></div>
      <div class="gl-tv__stats"></div>
    </header>
    <div class="gl-tv__topic" hidden>
      <span class="gl-tv__topic-badge">TOPIC</span>
      <div class="gl-tv__topic-track"><span class="gl-tv__topic-text"></span></div>
    </div>
    <main class="gl-tv__grid">
      <section class="gl-tv__col">
        <h2 class="gl-tv__h">다음 교대 <span class="gl-tv__count" data-tv-count="up"></span></h2>
        <ul class="gl-tv__upcoming"></ul>
      </section>
      <section class="gl-tv__col">
        <h2 class="gl-tv__h">대기 순서 <span class="gl-tv__count" data-tv-count="wait"></span></h2>
        <ol class="gl-tv__waiting"></ol>
      </section>
    </main>`;
  root.addEventListener("click", (e) => {
    const el = e.target instanceof Element ? e.target : null;
    const tg = el?.closest("[data-tv-setting]");
    if (tg) {
      const key = tg.getAttribute("data-tv-setting");
      const next = !getDisplaySettings()[key];
      void setDisplaySetting(key, next).catch((err) => console.warn("setDisplaySetting:", err));
      showChrome();
      return;
    }
    if (el?.closest("[data-tv-close]")) {
      if (canManageGlobalLayoutOps()) closeTvMode();
    }
    else if (el?.closest("[data-tv-fullscreen]")) {
      if (document.fullscreenElement) void document.exitFullscreen?.();
      else void root?.requestFullscreen?.().catch(() => {});
    }
  });
  root.addEventListener("pointermove", showChrome);
  root.addEventListener("pointerdown", showChrome); // 휴대폰: 화면을 톡 치면 버튼이 나온다
  renderAdminToggles();
  window.addEventListener("resize", render);
  document.body.appendChild(root);
  document.body.classList.add("gl-tv-open");
  // TV 가 화면을 덮었으니 부팅 가림(global-layout.html han-pit-gl-tv-boot)을 푼다 — 알림·모달은 보여야 한다
  document.documentElement.classList.remove("gl-tv-boot");
  document.addEventListener("keydown", onKeydown, true);
  document.addEventListener("visibilitychange", onVisibility);
  render();
  showChrome();
  timer = window.setInterval(render, 1000);
  void requestWakeLock();
}

export function closeTvMode() {
  if (!root) return;
  seenInstantKeys = null;
  if (timer) clearInterval(timer);
  timer = 0;
  if (hideChromeTimer) clearTimeout(hideChromeTimer);
  hideChromeTimer = 0;
  if (document.fullscreenElement) void document.exitFullscreen?.().catch?.(() => {});
  window.removeEventListener("resize", render);
  root.remove();
  root = null;
  document.body.classList.remove("gl-tv-open");
  document.documentElement.classList.remove("gl-tv-boot"); // PC 관리자 — 배치도를 보이게
  document.removeEventListener("keydown", onKeydown, true);
  document.removeEventListener("visibilitychange", onVisibility);
  void wakeLock?.release?.().catch?.(() => {});
  wakeLock = null;
  // ?tv=1 로 들어왔으면 주소에서 지워, 새로고침해도 다시 TV 로 들어가지 않게
  try {
    const url = new URL(location.href);
    if (url.searchParams.has("tv")) {
      url.searchParams.delete("tv");
      history.replaceState(history.state, "", url.toString());
    }
  } catch {
    /* noop */
  }
}

/** 주소에 ?tv=1 이 있으면 TV 모드로 시작 */
export function maybeOpenTvModeFromUrl() {
  try {
    const v = new URL(location.href).searchParams.get("tv");
    if (v === "1" || v === "true") openTvMode();
  } catch {
    /* noop */
  }
}

/* ---------------- TV 버튼 · 자동 열기 ---------------- */

let fab = null;
let autoOpened = false;
let autoOpenedForWorker = false;

/**
 * 근무자(운영 권한 없음) — 기기와 관계없이 처음부터 TV 화면. 닫아도 오른쪽 아래 TV 버튼으로 다시 연다.
 * 관리자 — 휴대폰 화면이면 처음부터 TV 화면(닫으면 일반 화면, TV 버튼으로 다시). PC 는 일반 화면.
 * 권한이 아직 확인되지 않았으면(GL.opsResolved) 아무것도 하지 않는다 — 관리자에게 TV 가 잠깐 떴다 사라지지 않게.
 */
/** 부팅 즉시(권한 확인 전) TV — 휴대폰·근무자 기기. PC 관리자로 확인되면 syncMobileTvEntry 가 닫는다 */
export function openTvModeAtBoot() {
  if (root) return;
  autoOpened = true;
  openTvMode();
}

export function syncMobileTvEntry() {
  if (GL.opsResolved !== true) return;
  const admin = canManageGlobalLayoutOps();
  const mobile = layoutIsMobile();
  // TV 버튼(오른쪽 아래)은 없앴다 — 근무자는 어디서나, 관리자는 휴대폰(접힌 화면)에서 항상 TV
  fab?.remove();
  fab = null;
  // 관리자가 휴대폰에서 자동으로 열린 TV 를 보다가 화면을 펼치면(PC·태블릿 폭) 배치도로
  if (admin && !mobile && autoOpened && root) {
    autoOpened = false;
    autoOpenedForWorker = false;
    closeTvMode();
    return;
  }
  if ((!admin || mobile) && !root) {
    autoOpened = true;
    autoOpenedForWorker = !admin;
    openTvMode();
  }
}

try {
  onDisplaySettingsChange(() => {
    renderAdminToggles();
    if (root) render();
    syncMobileTvEntry();
  });
  window.addEventListener("resize", () => syncMobileTvEntry());
} catch {
  /* noop */
}
