/** 허브 관리자 저장 공통 보조 — 시스템 관리자 확인, 이메일로 대상 계정 찾기 — hub-admin-firestore.js 에서 분리 */
import {
  collection,
  getDocs,
  limit,
  query,
  where
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { db } from "../firebase.js";
import { sanitizeAllowedEvents } from "../shared/auth-helpers.js";
import { getIsAdminUser } from "./hub-helpers.js";
import { hubState } from "./hub-state.js";

/** allowedEvents=true 인 대회만 opsTournamentIds 에 반영 (해제 후 stale id 가 admin 으로 부활하는 것 방지) */
export function buildOpsTournamentIds(nextAllowed = {}) {
  return Object.keys(sanitizeAllowedEvents(nextAllowed));
}

/** 대회 관리(생성·삭제)·유저 직접 허용·코드 관리 — 시스템 admin 전용 (Firestore rules 의 isAdminEmailToken() 과 동일 기준) */
export function requireHubSystemAdmin(actionLabel = "이 작업") {
  if (getIsAdminUser(hubState.currentUser, hubState.currentUserProfile)) return true;
  alert(`${actionLabel}은(는) 시스템 admin 계정만 가능합니다.`);
  return false;
}

export async function collectTargetUidsForEmail(uid, email = "") {
  const targetUids = new Set([uid]);
  const mail = String(email || "").trim().toLowerCase();
  if (!mail) return targetUids;

  for (const u of hubState.usersCache) {
    if (String(u.email || "").trim().toLowerCase() === mail) targetUids.add(u.uid);
  }

  for (const variant of [...new Set([mail, String(email || "").trim()].filter(Boolean))]) {
    try {
      const snap = await getDocs(
        query(collection(db, "users"), where("email", "==", variant), limit(12))
      );
      for (const d of snap.docs) targetUids.add(d.id);
    } catch (err) {
      console.warn("[collectTargetUidsForEmail] query failed:", variant, err);
    }
  }

  return targetUids;
}
