/**
 * QR 착석 확인 — 관리자 캔버스 표시.
 *
 * 켜고 끄기: tournaments/{tid}/global_waiting_meta/displaySettings.seatCheckAt (켠 시각 ms, 0/없음 = 꺼짐)
 *   — 좌석 QR 페이지(seat-qr.html)에서 바꾼다. 켠 시각 전에 시작된 배치는 판정하지 않는다.
 * 확인 기록: tournaments/{tid}/seat_checks/{seatId} — 서버(functions/seat-check.js)만 쓴다.
 * 판정: js/shared/seat-check-status.js
 *
 * Seat 박스 왼쪽 위 모서리에 작은 표시:
 *   ✓ 찍음 · ⏳ 아직(기한 전) · ⚠ 기한(교대 확정) 지나도 안 찍음
 * 매초 타이머(app.js → updateCanvasSeatTimerClasses)에서 다시 계산한다.
 */
import { db } from "../firebase.js";
import { collection, onSnapshot } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { GL } from "./state.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import { getSeatCheckStatus } from "../shared/seat-check-status.js";

let unsub = null;
let watchTid = "";
/** seatId → 확인 기록 */
let checks = new Map();

export function seatCheckEnabledAt() {
  return Number(GL.displaySettings?.seatCheckAt || 0) || 0;
}

/** 관리자 + 기능 켜짐일 때만 구독 — 매초 불려도 이미 구독 중이면 아무것도 안 함 */
export function watchSeatChecks() {
  const tid = String(GL.tournamentId || "").trim();
  const want = !!tid && canManageGlobalLayoutOps() && seatCheckEnabledAt() > 0;
  if (!want) {
    if (unsub) stopSeatCheckWatch();
    return;
  }
  if (unsub && watchTid === tid) return;
  stopSeatCheckWatch();
  watchTid = tid;
  unsub = onSnapshot(
    collection(db, "tournaments", tid, "seat_checks"),
    (snap) => {
      const next = new Map();
      snap.forEach((d) => {
        const data = d.data() || {};
        next.set(String(data.seatId || d.id).trim(), data);
      });
      checks = next;
    },
    (err) => {
      console.warn("seat checks watch:", err?.code || err);
      unsub = null;
      watchTid = "";
    }
  );
}

export function stopSeatCheckWatch() {
  if (unsub) unsub();
  unsub = null;
  watchTid = "";
  checks = new Map();
}

function fmtClock(ms) {
  const d = new Date(Number(ms) || 0);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** Seat 하나의 표시 — { state, text, title } (state "" 이면 숨김) */
export function seatCheckBadge(seat, now = Date.now()) {
  const enabledAt = seatCheckEnabledAt();
  if (!enabledAt || !canManageGlobalLayoutOps()) return { state: "", text: "", title: "" };
  const seatId = String(seat?.seatId || "").trim();
  const st = getSeatCheckStatus(seat, checks.get(seatId) || null, { enabledAt, now });
  if (st.state === "ok") return { state: "ok", text: "✓", title: `QR 착석 확인 ${fmtClock(st.at)}` };
  if (st.state === "waiting") return { state: "waiting", text: "⏳", title: `QR 착석 확인 기다리는 중 (${fmtClock(st.dueAt)}까지)` };
  if (st.state === "missing") return { state: "missing", text: "⚠", title: `QR 착석 확인 안 됨 (${fmtClock(st.dueAt)} 지남)` };
  return { state: "", text: "", title: "" };
}

/** 캔버스 Seat 박스 DOM 에 표시 반영 (박스 안의 .seat-check-badge) */
export function applySeatCheckBadge(box, seat, now = Date.now()) {
  const el = box?.querySelector?.(".seat-check-badge");
  if (!el) return;
  const b = seatCheckBadge(seat, now);
  // className 은 다시 그릴 때마다 새로 정해지므로 매번 맞춘다
  box.classList.toggle("is-seat-check-missing", b.state === "missing");
  if (el.dataset.state === b.state && el.title === b.title) return;
  el.dataset.state = b.state;
  el.hidden = !b.state;
  el.textContent = b.text;
  el.title = b.title;
  el.setAttribute("aria-label", b.title);
}
