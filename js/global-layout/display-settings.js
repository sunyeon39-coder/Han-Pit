/**
 * 화면 표시 설정 (대회별, 관리자가 켜고 끔 — 모든 기기에 같이 적용)
 *   tournaments/{tid}/global_waiting_meta/displaySettings
 *     mobileTv  — 휴대폰에서 이 페이지를 열면 TV 화면으로 (오른쪽 아래 TV 버튼으로 다시 열기)
 *     tvInstant — TV "다음 교대"에 배치확인 즉시 표시(공개 5분 기다리지 않음) + 즉시확인·확정된 교대도
 *                 5분 동안 "완료"로 표시
 */
import { db } from "../firebase.js";
import { doc, onSnapshot, serverTimestamp, setDoc } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { GL } from "./state.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";

let unsub = null;
let watchTid = "";
const listeners = new Set();

function ref(tid) {
  return doc(db, "tournaments", String(tid || "").trim(), "global_waiting_meta", "displaySettings");
}

export function getDisplaySettings() {
  const d = GL.displaySettings || {};
  return { mobileTv: d.mobileTv === true, tvInstant: d.tvInstant === true };
}

export function onDisplaySettingsChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function watchDisplaySettings(tid) {
  const next = String(tid || "").trim();
  if (unsub && watchTid === next) return stopDisplaySettingsWatch;
  stopDisplaySettingsWatch();
  watchTid = next;
  if (!next) return stopDisplaySettingsWatch;
  unsub = onSnapshot(
    ref(next),
    (snap) => {
      GL.displaySettings = snap.exists() ? snap.data() || {} : {};
      for (const fn of listeners) {
        try {
          fn(getDisplaySettings());
        } catch (err) {
          console.warn("display settings listener:", err);
        }
      }
    },
    (err) => console.warn("display settings watch:", err?.code || err)
  );
  return stopDisplaySettingsWatch;
}

export function stopDisplaySettingsWatch() {
  if (unsub) unsub();
  unsub = null;
  watchTid = "";
}

export async function setDisplaySetting(key, value) {
  const tid = String(GL.tournamentId || "").trim();
  if (!tid || !canManageGlobalLayoutOps()) throw new Error("not_allowed");
  GL.displaySettings = { ...(GL.displaySettings || {}), [key]: value === true };
  for (const fn of listeners) fn(getDisplaySettings());
  await setDoc(ref(tid), { [key]: value === true, updatedAt: Date.now(), updatedAtServer: serverTimestamp() }, { merge: true });
}
