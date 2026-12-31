/**
 * QR 착석 확인 — 로그인 안 된 채 QR 을 찍었을 때 로그인 후 돌아갈 곳 (js/seat-check.js ↔ js/login/main.js)
 */
export const PENDING_SEAT_CHECK_KEY = "hanpit.pendingSeatCheck";
const MAX_AGE_MS = 15 * 60 * 1000;

/** 로그인 직후 — 15분 안에 찍은 QR 이 있으면 그 확인 화면 주소 (꺼내면서 지운다), 없으면 "" */
export function takePendingSeatCheckUrl(now = Date.now()) {
  try {
    const raw = localStorage.getItem(PENDING_SEAT_CHECK_KEY);
    if (!raw) return "";
    localStorage.removeItem(PENDING_SEAT_CHECK_KEY);
    const p = JSON.parse(raw);
    const t = String(p?.t || "").trim();
    const s = String(p?.s || "").trim();
    if (!t || !s || !(now - Number(p?.at || 0) <= MAX_AGE_MS)) return "";
    return `./seat-check.html?t=${encodeURIComponent(t)}&s=${encodeURIComponent(s)}`;
  } catch {
    return "";
  }
}
