/**
 * 연결 끊김 표시 — 인터넷이 끊기거나 Firestore 실시간 동기화가 서버와 끊기면
 * 화면 위에 빨간 띠를 띄운다(오래된 화면을 보고 배치하는 실수 방지).
 * 이미 구독 중인 작은 설정 문서(rotationChains)를 metadata 변경까지 함께 들어
 * fromCache 로 서버 연결 여부를 본다 — 같은 문서라 읽기 비용은 늘지 않는다.
 */
import { db } from "../firebase.js";
import { doc, onSnapshot } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";

const SHOW_AFTER_MS = 4000; // 잠깐 끊겼다 붙는 건 무시
const START_GRACE_MS = 8000; // 처음 열 때 캐시부터 오는 건 무시

let unsub = null;
let watchTid = "";
let startedAt = 0;
let serverLost = false;
let showTimer = 0;
let shown = false;
let bannerEl = null;
let hideTimer = 0;

function isDisconnected() {
  return !navigator.onLine || serverLost;
}

function ensureBanner() {
  if (bannerEl?.isConnected) return bannerEl;
  bannerEl = document.createElement("div");
  bannerEl.className = "gl-conn-banner";
  bannerEl.setAttribute("role", "status");
  bannerEl.setAttribute("aria-live", "polite");
  bannerEl.hidden = true;
  document.body.appendChild(bannerEl);
  return bannerEl;
}

function render() {
  const el = ensureBanner();
  clearTimeout(hideTimer);
  if (shown) {
    el.className = "gl-conn-banner is-down";
    el.innerHTML =
      `<span class="gl-conn-banner__dot"></span>` +
      `<b>연결 끊김</b><span>화면이 최신이 아닐 수 있어요. 연결이 돌아온 뒤에 배치하세요.</span>`;
    el.hidden = false;
    document.body.classList.add("gl-conn-down");
  } else if (!el.hidden && el.classList.contains("is-down")) {
    el.className = "gl-conn-banner is-up";
    el.innerHTML = `<span class="gl-conn-banner__dot"></span><b>다시 연결됨</b>`;
    document.body.classList.remove("gl-conn-down");
    hideTimer = window.setTimeout(() => {
      el.hidden = true;
    }, 2500);
  }
}

function evaluate() {
  const down = isDisconnected();
  if (down && !shown) {
    if (showTimer) return;
    const wait = Math.max(SHOW_AFTER_MS, startedAt + START_GRACE_MS - Date.now());
    showTimer = window.setTimeout(() => {
      showTimer = 0;
      if (isDisconnected()) {
        shown = true;
        render();
      }
    }, wait);
  } else if (!down) {
    clearTimeout(showTimer);
    showTimer = 0;
    if (shown) {
      shown = false;
      render();
    }
  }
}

let windowBound = false;
function bindWindowOnce() {
  if (windowBound) return;
  windowBound = true;
  window.addEventListener("online", evaluate);
  window.addEventListener("offline", evaluate);
}

export function watchConnectionStatus(tid) {
  const next = String(tid || "").trim();
  if (unsub && watchTid === next) return stopConnectionStatusWatch;
  stopConnectionStatusWatch();
  watchTid = next;
  startedAt = Date.now();
  serverLost = false;
  bindWindowOnce();
  if (next) {
    unsub = onSnapshot(
      doc(db, "tournaments", next, "global_waiting_meta", "rotationChains"),
      { includeMetadataChanges: true },
      (snap) => {
        serverLost = Boolean(snap.metadata?.fromCache);
        evaluate();
      },
      (err) => {
        // 구독이 끊겼으면 판단 근거가 없으니 "끊김" 상태로 묶어 두지 않는다(띠가 영원히 남지 않게)
        console.warn("connection watch:", err?.code || err);
        unsub = null;
        serverLost = false;
        evaluate();
      }
    );
  }
  evaluate();
  return stopConnectionStatusWatch;
}

export function stopConnectionStatusWatch() {
  if (unsub) unsub();
  unsub = null;
  watchTid = "";
  serverLost = false;
  clearTimeout(showTimer);
  showTimer = 0;
  clearTimeout(hideTimer);
  shown = false;
  if (bannerEl) bannerEl.hidden = true;
  document.body.classList.remove("gl-conn-down");
}
