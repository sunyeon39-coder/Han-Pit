import { auth } from "./firebase.js";
import {
  signInWithPopup,
  signInWithRedirect,
  onAuthStateChanged,
  signOut
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";
import { createGoogleAuthProvider } from "./shared/google-auth-provider.js";
import { clearLoginProfileCache } from "./shared/login-profile-cache.js";
import { clearAuthLaunchHint, leaveForLoginAfterSignedOut } from "./shared/auth-launch-hint.js";
import {
  isGoogleOAuthLikelyBlockedBrowser,
  shouldPreferGoogleRedirectOverPopup,
  markOAuthRedirectPending,
  clearOAuthRedirectPending
} from "./shared/google-oauth-environment.js";

export async function loginWithGoogle() {
  if (isGoogleOAuthLikelyBlockedBrowser()) {
    throw new Error(
      "IN_APP_BROWSER: Google 로그인은 Chrome 또는 Safari 등 일반 브라우저에서만 사용할 수 있습니다."
    );
  }

  // 팝업 전에 await signOut 하면 iPhone Safari·PWA에서 "사용자가 누른 직후" 조건이 깨져
  // 팝업이 차단되고, 다른 도메인(firebaseapp.com) 리다이렉트로 넘어가 계정을 골라도
  // 로그인이 안 붙는 원인이 됐다. signInWithPopup 은 기존 로그인 사용자를 알아서 교체한다.

  const provider = createGoogleAuthProvider();

  if (shouldPreferGoogleRedirectOverPopup()) {
    markOAuthRedirectPending();
    await signInWithRedirect(auth, provider);
    return null;
  }

  try {
    const result = await signInWithPopup(auth, provider);
    return result.user;
  } catch (error) {
    console.error("loginWithGoogle popup error:", error);

    const fallbackCodes = [
      "auth/popup-blocked",
      "auth/popup-closed-by-user",
      "auth/cancelled-popup-request",
      "auth/operation-not-supported-in-this-environment"
    ];

    if (fallbackCodes.includes(error?.code)) {
      markOAuthRedirectPending();
      await signInWithRedirect(auth, provider);
      return null;
    }

    throw error;
  }
}

export function requireAuth(onAuthed) {
  onAuthStateChanged(auth, (user) => {
    if (!user) {
      leaveForLoginAfterSignedOut();
    } else {
      onAuthed(user);
    }
  });
}

/** 로그아웃 시 이 기기에 남은 프로필·운영 권한 힌트 제거 — 다음 사용자에게 이전 계정 권한 UI가 비치지 않게 */
function clearLocalSessionCaches() {
  clearLoginProfileCache();
  clearAuthLaunchHint();
  try {
    for (const store of [localStorage, sessionStorage]) {
      for (let i = store.length - 1; i >= 0; i -= 1) {
        const key = store.key(i);
        if (key && key.startsWith("hanpit_gl_ops_hint_v1_")) store.removeItem(key);
      }
    }
  } catch {
    /* ignore */
  }
}

export async function logout() {
  // 로그인 상태가 필요한 정리 작업(예: 통합배치도 "배치중" 표시 삭제)을 잠깐 기다린다
  try {
    const hooks = Array.isArray(window.hanPitBeforeLogoutHooks) ? window.hanPitBeforeLogoutHooks : [];
    if (hooks.length) {
      await Promise.race([
        Promise.allSettled(hooks.map((fn) => Promise.resolve().then(fn))),
        new Promise((r) => setTimeout(r, 1500))
      ]);
    }
  } catch {
    /* ignore */
  }
  // 이 기기를 이 계정의 알림 기기 목록에서 뺀다 (공용 휴대폰에서 다른 계정 알림이 계속 오지 않게)
  try {
    const uid = auth.currentUser?.uid;
    if (uid) {
      await Promise.race([
        import("./shared/fcm-web-push.js").then((m) => m.forgetThisDevicePushToken(uid)),
        new Promise((r) => setTimeout(r, 1500))
      ]);
    }
  } catch {
    /* ignore */
  }
  clearOAuthRedirectPending();
  clearLocalSessionCaches();
  await signOut(auth);
  location.replace("./login.html");
}
