import { IX } from "./state.js";
import { getAttendanceDocId } from "./dealer-attendance-refs.js";
import { scheduleRenderDealerOps } from "./dealer-attendance-render.js";

export function snapshotAttendanceEntry(tournamentId = "", uid = "") {
  const docId = getAttendanceDocId(tournamentId, uid);
  const cur = IX.dealerAttendanceMap.get(docId);
  return cur ? { ...cur } : null;
}

export function applyOptimisticAttendanceEntry(tournamentId = "", uid = "", entry = null) {
  const docId = getAttendanceDocId(tournamentId, uid);
  // 진행 중인 한 번 읽기(loadDealerAttendanceOnce)가 이 값을 예전 값으로 덮지 않게 — 실시간 스냅샷과 같은 취급
  IX.dealerAttendanceRealtimeRev += 1;
  if (!entry) {
    IX.dealerAttendanceMap.delete(docId);
  } else {
    IX.dealerAttendanceMap.set(docId, { ...entry });
  }
  scheduleRenderDealerOps();
}

export function restoreAttendanceSnapshot(tournamentId = "", uid = "", snapshot = null) {
  applyOptimisticAttendanceEntry(tournamentId, uid, snapshot);
}
