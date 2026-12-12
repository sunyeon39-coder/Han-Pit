/**
 * 서버 교대 처리 지연 경고 — 교대 예약(incomingPerson/incomingAt)은 서버 스케줄러
 * (functions finalizeIncomingSeatSwaps, 1분 크론)가 incomingAt + 10분에 확정한다.
 * 결제 중단·Cloud Scheduler 503 등으로 스케줄러가 멈추면 화면엔 "(+N)"만 쌓이고 아무도
 * 모른 채 지나가서(2026-12-10~11), 예정 시각을 넉넉히(5분) 넘긴 예약이 남아 있으면 운영자
 * 화면 위에 경고 띠를 띄운다. 즉시확인은 incomingAt 을 10분 당겨 쓰므로 같은 기준으로 맞다.
 * 매초 타이머에서 호출되며, 매번 현재 좌석 목록에서 다시 계산한다(별도 구독·읽기 없음).
 */
import { GL } from "./state.js";
import { isEmptyPerson, toMillis } from "./utils.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";

const SETTLE_MS = 10 * 60 * 1000; // functions SEAT_SWAP_SETTLE_MS 와 동일
const GRACE_MS = 5 * 60 * 1000; // 1분 크론 + 콜드스타트·시계 오차 여유
const MAX_LABELS = 4;

let bannerEl = null;
let lastKey = "";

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
  // 근무자 화면엔 안 띄움. 연결이 끊긴 동안은 화면 데이터가 오래된 것이라 판단하지 않는다.
  const stalled =
    canManageGlobalLayoutOps() && !document.body.classList.contains("gl-conn-down")
      ? findStalledIncomingSeats()
      : [];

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
