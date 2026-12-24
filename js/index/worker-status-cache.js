/**
 * 근무자 "내 근무 상태" 마지막 값 — 이 기기 localStorage.
 *
 * 앱을 열 때 Firebase 인증이 서버에 계정 확인(accounts:lookup)을 끝내야 로그인이 복원되는데,
 * 현장 와이파이가 느리면 이게 최대 30초 걸려 그동안 카드 자리가 통째로 비어 있었다 (2026-12-23).
 * 서버 기준으로 확인된 마지막 상태를 저장해 두고, 확인 전에는 그 값을 "확인 중"으로 먼저 보여 준다.
 * 화면 표시용으로만 쓴다 — 출근·퇴근 처리는 항상 서버 값으로 한다.
 */
import { getOperationalDayKey } from "../shared/attendance-operational-day.js";

const KEY = (uid, tid) => `hanpit_worker_status_v1_${tid}_${uid}`;

/** @param {{ status: string, checkedInAt?: number|null, checkedOutAt?: number|null }} snap */
export function saveWorkerStatusCache(uid, tid, snap) {
  if (!uid || !tid || !snap?.status) return;
  try {
    const next = {
      status: String(snap.status),
      checkedInAt: Number(snap.checkedInAt || 0) || null,
      checkedOutAt: Number(snap.checkedOutAt || 0) || null,
      day: getOperationalDayKey()
    };
    // 내 자리(SEAT·이벤트) — 미리 보기에서도 바로 보이게
    if (snap.seat?.label) next.seat = { label: String(snap.seat.label), event: String(snap.seat.event || ""), incoming: snap.seat.incoming === true };
    const raw = JSON.stringify(next);
    if (localStorage.getItem(KEY(uid, tid)) !== raw) localStorage.setItem(KEY(uid, tid), raw);
  } catch {
    /* 저장 공간 없음·사생활 보호 모드 — 미리 보기만 못 할 뿐 */
  }
}

/** 오늘(06:00 기준 운영일)에 저장된 값만 돌려준다 */
export function readWorkerStatusCache(uid, tid) {
  if (!uid || !tid) return null;
  try {
    const o = JSON.parse(localStorage.getItem(KEY(uid, tid)) || "null");
    if (!o?.status || o.day !== getOperationalDayKey()) return null;
    return o;
  } catch {
    return null;
  }
}
