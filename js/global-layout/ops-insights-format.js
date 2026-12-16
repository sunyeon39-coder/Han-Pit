/** 운영 보조 창 공통 — 시간·Seat 이름·사람 키 */
import { seatCanvasDigitsOnly } from "./utils.js";

export const MIN = 60 * 1000;

export function fmtShort(ms) {
  const totalMin = Math.floor(Math.max(0, ms) / MIN);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h ? `${h}시간 ${m}분` : `${m}분`;
}

export function seatLabel(s) {
  return `SEAT ${seatCanvasDigitsOnly(s?.label, s?.no) || String(s?.label ?? s?.no ?? "").trim() || "-"}`;
}

export function personKey({ uid = "", name = "" } = {}) {
  const u = String(uid || "").trim();
  if (u) return `u:${u}`;
  return `n:${String(name || "").trim()}`;
}
