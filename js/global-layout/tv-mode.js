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
import { isUnassignedSeat } from "./unassigned-seat.js";
import { escapeHtml, isEmptyPerson, isPersonInPostSwapGrace } from "./utils.js";
import {
  getCurrentTournamentWaiting,
  getCurrentTournamentPreShift,
  partitionWaitingForMobileDisplay,
  getWaitingDisplayStartMs
} from "./waiting.js";
import { getBlockedSeatIds } from "./rotation-chain.js";
import { getDisplaySettings, onDisplaySettingsChange, setDisplaySetting } from "./display-settings.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import { layoutIsMobile } from "../layout/layout-main-route-env.js";
import { topicTextForLang } from "../shared/topic-i18n.js";
import { holdAlertAudioSession, playIosMediaBeep } from "../shared/alert-audio-session.js";
import { playChime } from "../shared/alert-chime.js";
import { myUid, isMeUid, fmtMinSec, fmtWait, clockText, computeUpcoming, seatEventTitle, seatLabel } from "./tv-upcoming.js";
import { fitList } from "./tv-fit.js";
import { openSeatQrScanner } from "../shared/seat-qr-scanner.js";
import { handlePushNudgeClick, pushNudgeHtml, visiblePushNudgeState } from "../shared/push-nudge.js";

let root = null;
let timer = 0;
let hideChromeTimer = 0;
let wakeLock = null;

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
    playChime(cueCtx, "seat");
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
            ${u.event ? `<span class="gl-tv-up__event gl-tv-chain__event">${escapeHtml(u.event)}</span>` : ""}<b class="gl-tv-chain__start">${escapeHtml(u.start)}</b><i class="gl-tv-chain__go">▶</i>${flow}${u.rest ? `<i class="gl-tv-chain__sep">›</i><span class="gl-tv-chain__rest">☕ ${escapeHtml(u.rest)}</span>` : ""}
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
function mySeatChipHtml(seats) {
  const chip = (tag, s, cls = "") => {
    const ev = seatEventTitle(s);
    return `<span class="gl-tv__me gl-tv__me--seat ${cls}">${tag}${ev ? ` <i>${escapeHtml(ev)}</i>` : ""} <b>${escapeHtml(seatLabel(s))}</b></span>`;
  };
  const cur = seats.find((s) => isMeUid(s?.personUid) && !isEmptyPerson(String(s?.person || "").trim()));
  // 지금 앉아 있는 Seat 에 본인이 교대 예정으로도 남아 있으면 "다음 자리"로 보이지 않게
  const inc = seats.find(
    (s) => s !== cur && isMeUid(s?.incomingPersonUid) && !isEmptyPerson(String(s?.incomingPerson || "").trim()) && !isMeUid(s?.personUid)
  );
  return (cur ? chip("내 자리", cur) : "") + (inc ? chip("다음 자리", inc, "is-soon") : "");
}

function myQueueChipHtml(waiting, seats = []) {
  if (canManageGlobalLayoutOps() || !myUid()) return "";
  const seatChips = mySeatChipHtml(seats);
  if (seatChips) return seatChips;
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
  // 「QR 찍기」 — QR 착석 확인이 켜진 대회에서, 근무자 화면이나 휴대폰에서만 (벽 TV 로 띄운 관리자 PC 에는 안 보이게)
  // 근무자: 머리 아래 큰 버튼 하나 / 휴대폰으로 TV 를 보는 관리자: 머리의 작은 버튼 (2026-12-31)
  const seatCheckOn = getDisplaySettings().seatCheckAt > 0;
  const isWorker = !canManageGlobalLayoutOps();
  const qrBtn = root.querySelector("[data-tv-qr]");
  if (qrBtn) {
    const showQr = seatCheckOn && !isWorker && layoutIsMobile();
    if (qrBtn.hidden === showQr) qrBtn.hidden = !showQr;
  }
  const qrBig = root.querySelector("[data-tv-qr-big]");
  if (qrBig) {
    const showBig = seatCheckOn && isWorker;
    if (qrBig.hidden === showBig) qrBig.hidden = !showBig;
  }
  syncTvPushNudge();
  // 첫 데이터 전 — "교대 없음/대기자 없음/0 근무"가 잠깐 보였다 바뀌는 깜빡임 방지
  const tvSeatsReady = GL.globalSeatsSnapshotSeen === true || seats.length > 0;
  // 서버 확인 전 목록이 나 하나뿐이면(기기 캐시에 본인 행만 있던 경우) 보여 주지 않는다 — 대기에 본인만 보였다
  const waitingUnconfirmedSelfOnly =
    GL.globalWaitingServerSynced !== true && waiting.length > 0 && waiting.every((w) => isMeUid(w.uid));
  if (waitingUnconfirmedSelfOnly) waiting.length = 0;
  const tvWaitingReady = GL.globalWaitingServerSynced === true || waiting.length > 0;
  renderTopic();
  // 근무자에겐 근무·빈 Seat·대기 숫자 없이 「내 자리」/내 대기 순서만 (2026-12-31)
  root.querySelector(".gl-tv__stats").innerHTML = !tvSeatsReady ? "" : !canManageGlobalLayoutOps() ? myQueueChipHtml(waiting, seats) : `
    <span><b>${occupied}</b> 근무</span>
    <span><b>${seats.filter((s) => isEmptyPerson(String(s?.person || "").trim()) && !blockedIds.has(String(s?.seatId || "").trim()) && !isUnassignedSeat(s)).length}</b> 빈 Seat</span>
    <span><b>${waiting.length}</b> 대기</span>${myQueueChipHtml(waiting, seats)}`;

  root.querySelector('[data-tv-count="up"]').textContent = upcoming.length ? String(upcoming.length) : "";
  root.querySelector('[data-tv-count="wait"]').textContent = waiting.length ? String(waiting.length) : "";
  root.querySelector(".gl-tv__upcoming").innerHTML = upcoming.length
    ? upcoming
        .map(
          (u) => u.isChain ? chainRowHtml(u) : `
        <li class="gl-tv-up ${u.instant ? "is-now" : ""} ${u.mine ? "is-me" : ""}">
          <span class="gl-tv-up__where">${u.event ? `<span class="gl-tv-up__event">${escapeHtml(u.event)}</span>` : ""}<span class="gl-tv-up__seat">${escapeHtml(u.seat)}</span></span>
          <span class="gl-tv-up__prev ${u.prev ? "" : "is-empty"}">${u.prev ? escapeHtml(u.prev) : "STANDBY"}</span>
          <span class="gl-tv-up__arrow" aria-hidden="true">←</span>
          <b class="gl-tv-up__next">${escapeHtml(u.next)}</b>
          <span class="gl-tv-up__time">${u.instant ? "지금" : escapeHtml(fmtMinSec(u.remainMs))}</span>
        </li>`
        )
        .join("")
    : tvSeatsReady ? `<li class="gl-tv-empty">예정된 교대가 없습니다</li>` : "";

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
    : tvWaitingReady ? `<li class="gl-tv-empty">대기자가 없습니다</li>` : "";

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

/** TV 화면 오른쪽 위 관리자 토글 — 바로 보이기 / 모바일 TV */
function renderAdminToggles() {
  const box = root?.querySelector(".gl-tv__admin");
  if (!box) return;
  if (!canManageGlobalLayoutOps()) {
    box.innerHTML = "";
    return;
  }
  // 다음 교대는 항상 배치확인 즉시 표시 — "바로 보이기" 토글은 없앰
  box.innerHTML = "";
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

/** 근무자 TV — 알림이 꺼져 있으면 머리 아래 안내 (관리자 PC 벽 TV 에는 안 보이게) */
function syncTvPushNudge() {
  const box = root?.querySelector(".gl-tv__push");
  if (!box) return;
  const state = canManageGlobalLayoutOps() ? "" : visiblePushNudgeState();
  if ((box.dataset.state || "") === state) return; // 매초 다시 그리면 「켜는 중…」 버튼이 되돌아간다
  box.dataset.state = state;
  box.innerHTML = pushNudgeHtml(state);
  box.hidden = !state;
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
      <div class="gl-tv__head-left">
        <button type="button" class="gl-tv__back" data-tv-back>Back</button>
        <button type="button" class="gl-tv__back gl-tv__qr" data-tv-qr hidden>QR 찍기</button>
        <div class="gl-tv__clock"></div>
      </div>
      <div class="gl-tv__stats"></div>
    </header>
    <button type="button" class="gl-tv__qr-big" data-tv-qr-big hidden>
      <span class="gl-tv__qr-big-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="1em" height="1em"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3M7 12h10"/></svg></span>
      <span class="gl-tv__qr-big-text"><b>QR 찍기</b><small>자리에 앉으면 테이블 QR 을 찍어 주세요</small></span>
    </button>
    <div class="gl-tv__push" hidden></div>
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
    // Back — 대회 index 로 (근무자·관리자 모두)
    // QR 착석 확인 — 앱 안에서 테이블 QR 찍기 (js/shared/seat-qr-scanner.js)
    // 알림 꺼짐 안내 — 「알림 켜기」 / 「나중에」
    if (handlePushNudgeClick(el, myUid(), () => {
      const box = root?.querySelector(".gl-tv__push");
      if (box) box.dataset.state = "-";
      syncTvPushNudge();
    })) return;
    if (el?.closest("[data-tv-qr], [data-tv-qr-big]")) {
      openSeatQrScanner();
      return;
    }
    if (el?.closest("[data-tv-back]")) {
      const tid = String(GL.tournamentId || "").trim();
      location.href = tid ? `./index.html?tournamentId=${encodeURIComponent(tid)}` : "./hub.html";
      return;
    }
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
