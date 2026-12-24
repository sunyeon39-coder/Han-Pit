/**
 * PWA 재실행 시 로그인 화면을 건너뛰기 위한 힌트 — "이 기기에 로그인된 계정이 있었다".
 * 실제 인증은 각 페이지의 onAuthStateChanged 가 확인하고, 로그아웃 상태면 힌트를 지운 뒤
 * login.html 로 보내므로 login ↔ hub 무한 이동이 생기지 않는다.
 * login.html 의 인라인 스크립트가 같은 키를 읽는다.
 */
const AUTH_LAUNCH_HINT_KEY = "hanpit_auth_launch_hint_v1";

export function setAuthLaunchHint(uid = "") {
  const id = String(uid || "").trim();
  if (!id) return;
  try {
    localStorage.setItem(AUTH_LAUNCH_HINT_KEY, id);
  } catch {
    /* ignore */
  }
}

/** 마지막으로 이 기기에서 로그인했던 uid (인증 복원 전 화면 미리 그리기용, 권한 판단에 쓰지 말 것) */
export function readAuthLaunchHint() {
  try {
    return String(localStorage.getItem(AUTH_LAUNCH_HINT_KEY) || "").trim();
  } catch {
    return "";
  }
}

export function clearAuthLaunchHint() {
  try {
    localStorage.removeItem(AUTH_LAUNCH_HINT_KEY);
  } catch {
    /* ignore */
  }
}

const AUTH_NULL_RETRY_KEY = "hanpit_auth_null_retry_at_v1";

/**
 * 로그인 상태가 없다고 나왔을 때 로그인 화면으로 보낸다.
 * 단, 이 기기에 로그인했던 기록(힌트)이 있으면 먼저 한 번 새로고침한다 — 휴대폰 저장소(IndexedDB)가
 * 잠깐 안 열리면 Firebase 가 저장된 로그인을 못 찾고 "로그아웃"으로 알려, 근무자가 다시 로그인해야 했다.
 * 직접 로그아웃하면 logout() 이 힌트를 먼저 지우므로 바로 로그인 화면으로 간다.
 * 2분 안에 또 같으면(진짜 로그아웃) 로그인 화면으로.
 */
export function leaveForLoginAfterSignedOut(loginUrl = "./login.html") {
  try {
    const hinted = Boolean(readAuthLaunchHint());
    const last = Number(sessionStorage.getItem(AUTH_NULL_RETRY_KEY) || 0);
    if (hinted && navigator.onLine !== false && Date.now() - last > 120_000) {
      sessionStorage.setItem(AUTH_NULL_RETRY_KEY, String(Date.now()));
      location.reload();
      return;
    }
  } catch {
    /* ignore */
  }
  clearAuthLaunchHint();
  location.replace(loginUrl);
}
