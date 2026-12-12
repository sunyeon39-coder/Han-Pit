/**
 * 서버 교대 처리 지연 경고 — 교대 예약(incomingPerson/incomingAt)은 서버 스케줄러
 * (functions finalizeIncomingSeatSwaps, 1분 크론)가 incomingAt + 10분에 확정한다.
 * 결제 중단·Cloud Scheduler 503 등으로 스케줄러가 멈추면 화면엔 "(+N)"만 쌓이고 아무도
 * 모른 채 지나가서(2026-12-10~11), 예정 시각을 넉넉히(5분) 넘긴 예약이 남아 있으면 운영자
 * 화면 위에 경고 띠를 띄운다. 즉시확인은 incomingAt 을 10분 당겨 쓰므로 같은 기준으로 맞다.
 * 매초 타이머에서 호출되며, 매번 현재 좌석 목록에서 다시 계산한다(별도 구독·읽기 없음).
 */
import { db } from "../firebase.js";
import { doc, onSnapshot } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { GL } from "./state.js";
import { isEmptyPerson, toMillis } from "./utils.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";

const SETTLE_MS = 10 * 60 * 1000; // functions SEAT_SWAP_SETTLE_MS 와 동일
const GRACE_MS = 5 * 60 * 1000; // 1분 크론 + 콜드스타트·시계 오차 여유
const MAX_LABELS = 4;

let bannerEl = null;
let lastKey = "";

/* ── 서버 생존 신호 ──────────────────────────────────────────────────────────
 * functions finalizeIncomingSeatSwaps 가 매분 layout_shared/serverHeartbeat.finalizeSwapsAt 을 쓴다.
 * 값을 이 기기 시계와 비교하지 않고 "값이 마지막으로 바뀐 걸 받은 시각(이 기기 기준)"만 본다 —
 * 기기 시계가 틀려도 오탐이 없다. 교대가 하나도 없을 때도 서버 멈춤을 먼저 알 수 있다. */
const HEARTBEAT_STALE_MS = 3.5 * 60 * 1000;
let hbUnsub = null;
let hbValue = 0;
let hbChangedAtLocal = 0;
let hbVisBound = false;

function startHeartbeatWatch() {
  if (hbUnsub) return;
  hbChangedAtLocal = Date.now(); // 처음 연 순간부터 유예
  hbUnsub = onSnapshot(
    doc(db, "layout_shared", "serverHeartbeat"),
    (snap) => {
      const v = Number(snap.data()?.finalizeSwapsAt || 0) || 0;
      if (v !== hbValue) {
        hbValue = v;
        hbChangedAtLocal = Date.now();
      }
    },
    (err) => {
      // 구독이 끊기면 판단하지 않는다(오탐 방지) — 다음 호출 때 다시 붙는다
      console.warn("server heartbeat watch:", err?.code || err);
      hbUnsub = null;
      hbChangedAtLocal = Date.now();
    }
  );
  if (!hbVisBound) {
    hbVisBound = true;
    // 백그라운드에서 돌아오면 스냅샷이 늦게 올 수 있어 다시 유예
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") hbChangedAtLocal = Date.now();
    });
  }
}

function stopHeartbeatWatch() {
  if (hbUnsub) hbUnsub();
  hbUnsub = null;
}

/** 서버 신호가 끊긴 지 몇 분째인지 (끊기지 않았으면 0) */
function heartbeatStaleMinutes(now = Date.now()) {
  if (!hbUnsub || !hbChangedAtLocal) return 0;
  const gap = now - hbChangedAtLocal;
  return gap > HEARTBEAT_STALE_MS ? Math.floor(gap / 60000) : 0;
}

function ensureBanner() {
  if (bannerEl?.isConnected) return bannerEl;
  bannerEl = document.createElement("div");
  bannerEl.className = "gl-stall-banner";
  bannerEl.setAttribute("role", "alert");
  bannerEl.hidden = true;
  document.body.appendChild(bannerEl);
  lastKey = "";
  return bannerEl;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

/** 예정 시각을 GRACE_MS 넘게 지났는데 아직 확정 안 된 교대 예약 좌석들 */
export function findStalledIncomingSeats(seats = GL.globalSeats, now = Date.now()) {
  return (seats || []).filter((s) => {
    if (isEmptyPerson(String(s?.incomingPerson || "").trim())) return false;
    const at = toMillis(s?.incomingAt);
    return at > 0 && now - at > SETTLE_MS + GRACE_MS;
  });
}

export function updateSwapStallBanner() {
  const canManage = canManageGlobalLayoutOps();
  if (canManage) startHeartbeatWatch();
  else stopHeartbeatWatch();
  // 근무자 화면엔 안 띄움. 연결이 끊긴 동안은 화면 데이터가 오래된 것이라 판단하지 않는다.
  const judge = canManage && !document.body.classList.contains("gl-conn-down");
  if (!judge) hbChangedAtLocal = Date.now(); // 연결이 돌아온 직후 바로 경고하지 않게
  const stalled = judge ? findStalledIncomingSeats() : [];
  const hbStaleMin = judge ? heartbeatStaleMinutes() : 0;

  if (hbStaleMin > 0) {
    const el = ensureBanner();
    const key = `hb|${hbStaleMin}|${stalled.length}`;
    if (key !== lastKey) {
      lastKey = key;
      el.innerHTML =
        `<span class="gl-stall-banner__dot"></span>` +
        `<b>서버 응답 없음</b>` +
        `<span>교대 자동 확정·알림 서버 신호가 ${hbStaleMin}분째 없어요` +
        `${stalled.length ? ` (확정 안 된 교대 ${stalled.length}건)` : ""}. 시스템 관리자에게 알려주세요.</span>`;
    }
    el.hidden = false;
    return;
  }

  if (!stalled.length) {
    if (bannerEl && !bannerEl.hidden) bannerEl.hidden = true;
    lastKey = "";
    return;
  }

  const labels = stalled
    .map((s) => String(s.label ?? s.no ?? "").trim())
    .filter(Boolean);
  const key = `${stalled.length}|${labels.join(",")}`;
  const el = ensureBanner();
  if (key !== lastKey) {
    lastKey = key;
    const shown = labels.slice(0, MAX_LABELS).join(", ");
    const more = labels.length > MAX_LABELS ? ` 외 ${labels.length - MAX_LABELS}` : "";
    const seatText = shown ? ` (${escapeHtml(shown)}${more})` : "";
    el.innerHTML =
      `<span class="gl-stall-banner__dot"></span>` +
      `<b>서버 교대 처리 지연</b>` +
      `<span>교대 ${stalled.length}건${seatText}이 예정 시각을 넘겨도 확정되지 않았어요. 시스템 관리자에게 알려주세요.</span>`;
  }
  el.hidden = false;
}
