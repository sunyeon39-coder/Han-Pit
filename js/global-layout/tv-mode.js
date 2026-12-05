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
import { getCurrentTournamentWaiting, partitionWaitingForMobileDisplay, getWaitingDisplayStartMs } from "./waiting.js";
import { SEAT_SWAP_REVEAL_DELAY_MS, SEAT_SWAP_SETTLE_MS } from "../shared/seat-notification-push.js";

const MIN = 60 * 1000;
let root = null;
let timer = 0;
let hideChromeTimer = 0;
let wakeLock = null;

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
  for (const s of seats) {
    if (s?.instantConfirm === true) continue;
    const incoming = String(s?.incomingPerson || "").trim();
    if (!isEmptyPerson(incoming)) {
      const at = toMillis(s.incomingAt);
      const elapsed = now - at;
      if (!at || elapsed < SEAT_SWAP_REVEAL_DELAY_MS || elapsed >= SEAT_SWAP_SETTLE_MS) continue;
      out.push({
        seat: seatLabel(s),
        next: incoming,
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
    if (!seatedAt || elapsed < SEAT_SWAP_REVEAL_DELAY_MS || elapsed >= SEAT_SWAP_SETTLE_MS) continue;
    out.push({ seat: seatLabel(s), next: person, prev: "", remainMs: seatedAt + SEAT_SWAP_SETTLE_MS - now });
  }
  return out.sort((a, b) => a.remainMs - b.remainMs);
}

function render() {
  if (!root) return;
  const now = Date.now();
  const seats = Array.isArray(GL.globalSeats) ? GL.globalSeats : [];
  const { normal } = partitionWaitingForMobileDisplay(getCurrentTournamentWaiting());
  const waiting = normal.filter((w) => !isPersonInPostSwapGrace(seats, { uid: w.uid, name: w.name }));
  const occupied = seats.filter((s) => !isEmptyPerson(String(s?.person || "").trim())).length;
  const upcoming = computeUpcoming(seats, now);

  root.querySelector(".gl-tv__clock").textContent = clockText(now);
  root.querySelector(".gl-tv__stats").innerHTML = `
    <span><b>${occupied}</b> 근무</span>
    <span><b>${seats.length - occupied}</b> 빈 Seat</span>
    <span><b>${waiting.length}</b> 대기</span>`;

  root.querySelector(".gl-tv__upcoming").innerHTML = upcoming.length
    ? upcoming
        .map(
          (u) => `
        <li class="gl-tv-up">
          <span class="gl-tv-up__seat">${escapeHtml(u.seat)}</span>
          <span class="gl-tv-up__names"><small class="gl-tv-up__prev">${u.prev ? escapeHtml(u.prev) : "빈 자리"}</small><span class="gl-tv-up__arrow" aria-hidden="true">→</span><b class="gl-tv-up__next">${escapeHtml(u.next)}</b></span>
          <span class="gl-tv-up__time">${escapeHtml(fmtMinSec(u.remainMs))}</span>
        </li>`
        )
        .join("")
    : `<li class="gl-tv-empty">예정된 교대가 없습니다</li>`;

  root.querySelector(".gl-tv__waiting").innerHTML = waiting.length
    ? waiting
        .map(
          (w, i) => `
        <li class="gl-tv-w ${i < 3 ? "is-next" : ""}">
          <span class="gl-tv-w__n">${i + 1}</span>
          <span class="gl-tv-w__name">${escapeHtml(String(w.name || w.uid || "-"))}</span>
          <span class="gl-tv-w__time">${escapeHtml(fmtWait(now - getWaitingDisplayStartMs(w)))}</span>
        </li>`
        )
        .join("")
    : `<li class="gl-tv-empty">대기자가 없습니다</li>`;
}

function showChrome() {
  if (!root) return;
  root.classList.add("show-chrome");
  if (hideChromeTimer) clearTimeout(hideChromeTimer);
  hideChromeTimer = window.setTimeout(() => root?.classList.remove("show-chrome"), 2500);
}

function onKeydown(e) {
  if (e.key === "Escape" && root) {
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
    <div class="gl-tv__chrome">
      <button type="button" class="gl-tv__btn" data-tv-fullscreen title="전체 화면">⛶</button>
      <button type="button" class="gl-tv__btn" data-tv-close title="나가기 (Esc)">✕</button>
    </div>
    <header class="gl-tv__head">
      <div class="gl-tv__clock"></div>
      <div class="gl-tv__stats"></div>
    </header>
    <main class="gl-tv__grid">
      <section class="gl-tv__col">
        <h2 class="gl-tv__h">다음 교대</h2>
        <ul class="gl-tv__upcoming"></ul>
      </section>
      <section class="gl-tv__col">
        <h2 class="gl-tv__h">대기 순서</h2>
        <ol class="gl-tv__waiting"></ol>
      </section>
    </main>`;
  root.addEventListener("click", (e) => {
    const el = e.target instanceof Element ? e.target : null;
    if (el?.closest("[data-tv-close]")) closeTvMode();
    else if (el?.closest("[data-tv-fullscreen]")) {
      if (document.fullscreenElement) void document.exitFullscreen?.();
      else void root?.requestFullscreen?.().catch(() => {});
    }
  });
  root.addEventListener("pointermove", showChrome);
  document.body.appendChild(root);
  document.body.classList.add("gl-tv-open");
  document.addEventListener("keydown", onKeydown, true);
  document.addEventListener("visibilitychange", onVisibility);
  render();
  showChrome();
  timer = window.setInterval(render, 1000);
  void requestWakeLock();
}

export function closeTvMode() {
  if (!root) return;
  if (timer) clearInterval(timer);
  timer = 0;
  if (hideChromeTimer) clearTimeout(hideChromeTimer);
  hideChromeTimer = 0;
  if (document.fullscreenElement) void document.exitFullscreen?.().catch?.(() => {});
  root.remove();
  root = null;
  document.body.classList.remove("gl-tv-open");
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
