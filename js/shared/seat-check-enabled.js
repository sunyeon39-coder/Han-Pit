/**
 * QR 착석 확인이 켜진 대회인지 — tournaments/{tid}/global_waiting_meta/displaySettings.seatCheckAt
 * 통합 배치도는 display-settings.js 가 이미 구독하므로, 그 밖의 화면(index 근무자 카드)에서 쓴다.
 */
import { db } from "../firebase.js";
import { doc, onSnapshot } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";

let unsub = null;
let watchTid = "";
let enabled = false;

export function isSeatCheckEnabled() {
  return enabled;
}

/** 같은 대회면 다시 구독하지 않는다. onChange 는 켜짐/꺼짐이 바뀔 때만 */
export function watchSeatCheckEnabled(tid, onChange) {
  const next = String(tid || "").trim();
  if (!next || (unsub && watchTid === next)) return;
  if (unsub) unsub();
  watchTid = next;
  enabled = false;
  unsub = onSnapshot(
    doc(db, "tournaments", next, "global_waiting_meta", "displaySettings"),
    (snap) => {
      const on = (Number(snap.exists() ? snap.data()?.seatCheckAt : 0) || 0) > 0;
      if (on === enabled) return;
      enabled = on;
      try {
        onChange?.(on);
      } catch (err) {
        console.warn("seat check enabled listener:", err);
      }
    },
    (err) => {
      console.warn("seat check enabled watch:", err?.code || err);
      unsub = null;
      watchTid = "";
    }
  );
}
