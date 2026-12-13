/**
 * 인증 복원 전 "미리 그리기"용 정보 — 이 기기에서 마지막으로 로그인했던 계정.
 *
 * Firebase 인증 복원에 수백 ms 가 걸려, 그동안 버튼·TOPIC·목록이 비어 있다가
 * 한꺼번에 튀어나오며 화면이 밀렸다. 이 값으로 먼저 그리고, 실제 로그인 확인 뒤
 * 각 페이지가 정식으로 다시 그린다.
 *
 * 화면 표시용으로만 쓴다. 권한·데이터 접근 판단은 반드시 실제 로그인 사용자와
 * 서버 규칙(Firestore rules)으로 한다.
 */
import { readAuthLaunchHint } from "./auth-launch-hint.js";
import { readLoginProfileCache } from "./login-profile-cache.js";

/** @returns {{ uid: string, profile: object | null } | null} */
export function readBootHintUser() {
  const uid = readAuthLaunchHint();
  if (!uid) return null;
  return { uid, profile: readLoginProfileCache(uid) };
}
