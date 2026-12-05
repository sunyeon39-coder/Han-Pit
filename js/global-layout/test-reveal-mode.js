/**
 * 테스트 모드 — "배치확인 = 교대 5분 전" (이 브라우저 탭에서만, 탭을 닫으면 꺼짐)
 *
 * 켜져 있으면 배치확인 직후 그 예약을 공개 시점(5분)만큼 앞당겨 저장한다:
 *  - 교대(스왑): incomingAt -5분 → 바로 공개·알림·TV 표시, 5분 뒤 서버가 확정
 *  - 빈 Seat 배치: seatedAt -5분 → 바로 공개·알림
 * 운영 중 실수로 켜 두지 않게 화면 위에 빨간 표시를 띄운다.
 */
import { db } from "../firebase.js";
import {
  doc,
  runTransaction,
  serverTimestamp,
  setDoc
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { GL } from "./state.js";
import { getGlobalSeatDocRef, isEmptyPerson } from "./utils.js";
import { SEAT_SWAP_REVEAL_DELAY_MS } from "../shared/seat-notification-push.js";

const KEY = "hanpit_test_reveal_now_v1";
let badge = null;

export function isTestRevealMode() {
  try {
    return sessionStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
}

export function setTestRevealMode(on) {
  try {
    if (on) sessionStorage.setItem(KEY, "1");
    else sessionStorage.removeItem(KEY);
  } catch {
    /* noop */
  }
  syncTestRevealBadge();
}

export function syncTestRevealBadge() {
  const on = isTestRevealMode();
  if (!on) {
    badge?.remove();
    badge = null;
    return;
  }
  if (badge) return;
  badge = document.createElement("div");
  badge.className = "gl-test-badge";
  badge.innerHTML = `테스트 모드 · 배치확인 = 교대 5분 전 <button type="button">끄기</button>`;
  badge.querySelector("button").addEventListener("click", () => setTestRevealMode(false));
  document.body.appendChild(badge);
}

/** 배치확인(예약 저장) 직후 호출 — 이 Seat 예약을 5분 앞당긴다 */
export async function backdateForTest(seatId) {
  const tid = String(GL.tournamentId || "").trim();
  const seat = (GL.globalSeats || []).find((s) => String(s?.seatId || "").trim() === String(seatId));
  const ref = seat ? getGlobalSeatDocRef(seat, tid) : null;
  if (!ref) return;
  const now = Date.now();
  const uid = await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists()) return "";
    const d = snap.data() || {};
    if (!isEmptyPerson(String(d.incomingPerson || "").trim())) {
      tx.set(ref, { incomingAt: (Number(d.incomingAt) || now) - SEAT_SWAP_REVEAL_DELAY_MS, updatedAt: now, updatedAtServer: serverTimestamp() }, { merge: true });
      return String(d.incomingPersonUid || "").trim();
    }
    if (!isEmptyPerson(String(d.person || "").trim()) && d.instantConfirm !== true) {
      tx.set(ref, { seatedAt: (Number(d.seatedAt) || now) - SEAT_SWAP_REVEAL_DELAY_MS, updatedAt: now, updatedAtServer: serverTimestamp() }, { merge: true });
      return String(d.personUid || "").trim();
    }
    return "";
  });
  // 그 딜러 알림도 지금 공개
  if (uid) await setDoc(doc(db, "layout_notifications", uid), { notifyAt: now, updatedAt: now }, { merge: true }).catch(() => {});
}
