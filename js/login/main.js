import { auth, db } from "../firebase.js";
import {
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";
import { createGoogleAuthProvider } from "../shared/google-auth-provider.js";
import {
  doc,
  getDoc,
  getDocFromServer,
  setDoc,
  updateDoc,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { resolveStoredUserRole } from "../shared/auth-helpers.js";
import { isAppDebugEnabled } from "../shared/app-debug.js";
import {
  isValidNicknameLength,
  readCommittedNicknameInput
} from "../shared/nickname-validation.js";
import {
  syncUserProfile,
  syncUserProfileFast,
  scheduleBackgroundUserProfileSync
} from "./user-sync.js";
import {
  buildOptimisticProfileFromAuthUser,
  readLoginProfileCache,
  writeLoginProfileCache
} from "../shared/login-profile-cache.js";
import { loadUserProfileFresh, raceFirestoreTimeout } from "../shared/load-user-profile.js";
import { isSameAuthSession } from "../shared/auth-session-guard.js";
import { bootstrapAppPush } from "../shared/fcm-web-push.js";
import { prefetchHubTournamentsCache } from "../hub/hub-loaders-realtime.js";
import { syncUserDisplayNameAfterNicknameChange } from "../shared/sync-user-waiting-display.js";
import { instantDismissAllBootLoaders } from "../shared/page-boot-shell.js";
import {
  isGoogleOAuthLikelyBlockedBrowser,
  shouldPreferGoogleRedirectOverPopup,
  markOAuthRedirectPending,
  clearOAuthRedirectPending,
  isOAuthRedirectPending,
  openCurrentUrlInAndroidChrome,
  openCurrentUrlInIosSystemSafari,
  copyCurrentUrlToClipboard
} from "../shared/google-oauth-environment.js";
import { takePendingSeatCheckUrl } from "../shared/pending-seat-check.js";

instantDismissAllBootLoaders();

const googleBtn = document.getElementById("googleLogin");
const signupModal = document.getElementById("signupModal");
const signupConfirm = document.getElementById("signupConfirm");
const loginBusyOverlay = document.getElementById("loginBusyOverlay");

const nicknameInput = document.getElementById("nicknameInput");
const phoneInput = document.getElementById("phoneInput");

const inAppGate = document.getElementById("inAppBrowserGate");
const openInChromeBtn = document.getElementById("openInChromeBtn");
const copyLoginUrlBtn = document.getElementById("copyLoginUrlBtn");

let selectedGender = "none";
let loginBusy = false;
let loginSessionUid = "";
let loginFlowInflight = null;
let signupModalOpen = false;

function setLoginBusy(active) {
  loginBusy = !!active;
  if (googleBtn) {
    googleBtn.disabled = loginBusy;
    googleBtn.setAttribute("aria-busy", loginBusy ? "true" : "false");
  }
  if (loginBusy) {
    loginBusyOverlay?.classList.remove("hidden");
    loginBusyOverlay?.setAttribute("aria-hidden", "false");
  } else {
    loginBusyOverlay?.classList.add("hidden");
    loginBusyOverlay?.setAttribute("aria-hidden", "true");
  }
}

function openSignupModal(profile = null) {
  const nickname = String(profile?.nickname || "").trim();
  if (nicknameInput) {
    nicknameInput.value = isValidNicknameLength(nickname) ? nickname : "";
  }

  if (phoneInput) {
    phoneInput.value = String(profile?.phone || "").trim();
  }

  selectedGender = String(profile?.gender || "none").trim() || "none";

  document.querySelectorAll(".gender-btn").forEach((btn) => {
    const gender = String(btn.dataset.gender || "none").trim();
    btn.classList.toggle("active", gender === selectedGender);
  });

  signupModalOpen = true;
  signupModal?.classList.remove("hidden");
}

document.querySelectorAll(".gender-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".gender-btn").forEach((b) => {
      b.classList.remove("active");
    });
    btn.classList.add("active");
    selectedGender = btn.dataset.gender || "none";
  });
});

const provider = createGoogleAuthProvider();

function wireInAppBrowserGate() {
  if (!isGoogleOAuthLikelyBlockedBrowser()) return;

  inAppGate?.classList.remove("hidden");
  if (googleBtn) {
    googleBtn.disabled = true;
    googleBtn.setAttribute("aria-disabled", "true");
  }

  openInChromeBtn?.addEventListener("click", () => {
    const s = navigator.userAgent || "";
    if (/Android/i.test(s)) openCurrentUrlInAndroidChrome();
    else if (/iPhone|iPad|iPod/i.test(s)) openCurrentUrlInIosSystemSafari();
    else window.open(location.href, "_blank", "noopener,noreferrer");
  });
  copyLoginUrlBtn?.addEventListener("click", async () => {
    const ok = await copyCurrentUrlToClipboard();
    alert(
      ok
        ? "주소를 복사했습니다. Chrome 또는 Safari 주소창에 붙여넣기 해 주세요."
        : "복사에 실패했습니다. 주소창의 URL을 직접 선택해 복사해 주세요."
    );
  });
}

wireInAppBrowserGate();

function hasValidNickname(profile = null) {
  return isValidNicknameLength(profile?.nickname || "");
}

async function readUserDocSnapFromServer(uid) {
  const userRef = doc(db, "users", uid);
  try {
    return await getDocFromServer(userRef);
  } catch {
    return await getDoc(userRef);
  }
}

function scheduleLoginProfileBackgroundSync(user) {
  if (!user?.uid) return;
  scheduleBackgroundUserProfileSync(user);
  void (async () => {
    try {
      if (typeof auth.authStateReady === "function") {
        await auth.authStateReady();
      }
      if (user.getIdToken) {
        await user.getIdToken();
      }
      const email = user.email || "";
      const fast = await syncUserProfileFast(user);
      if (!fast.ok || !hasValidNickname(fast.profile)) {
        await syncUserProfile(user);
      }
      const fresh = await raceFirestoreTimeout(
        loadUserProfileFresh(user.uid, email, { preferCacheFirst: true }),
        8000
      );
      if (fresh) writeLoginProfileCache(user.uid, fresh);
    } catch (err) {
      console.warn("[login] background profile sync:", err);
    }
  })();
}

function redirectToHubImmediately() {
  void bootstrapAppPush(auth.currentUser?.uid);
  // 로그인 전에 테이블 QR 을 찍었으면 착석 확인 화면으로 돌아간다 (js/seat-check.js)
  const seatCheckUrl = takePendingSeatCheckUrl();
  if (seatCheckUrl) {
    location.replace(seatCheckUrl);
    return;
  }
  void prefetchHubTournamentsCache();
  location.replace("./hub.html");
}

function completeLoginWithProfile(user, profile) {
  writeLoginProfileCache(user.uid, profile);
  scheduleLoginProfileBackgroundSync(user);

  if (isAppDebugEnabled()) {
    console.debug("[LOGIN FLOW]", {
      uid: user.uid,
      email: user.email || "",
      nickname: profile?.nickname,
      role: profile?.role
    });
  }

  redirectToHubImmediately();
}

function profileMatchesAuthUser(user, profile) {
  const mail = String(user?.email || "").trim().toLowerCase();
  const cachedMail = String(profile?.email || "").trim().toLowerCase();
  return !mail || !cachedMail || mail === cachedMail;
}

async function resolveStoredProfileForLogin(user) {
  const cached = readLoginProfileCache(user.uid);

  if (cached && hasValidNickname(cached) && profileMatchesAuthUser(user, cached)) {
    return cached;
  }

  // PWA 복귀 직후 Firestore 연결이 늦으면 getDoc 이 한참 멈춰 로그인 화면에 갇혔다 — 단계마다 시간 제한
  const fast = (await raceFirestoreTimeout(syncUserProfileFast(user), 6000)) || {
    ok: false,
    timedOut: true
  };
  if (fast.ok && hasValidNickname(fast.profile)) return fast.profile;

  let full = null;
  if (!fast.ok || fast.needsFullSync) {
    full = (await raceFirestoreTimeout(syncUserProfile(user), 8000)) || { ok: false, timedOut: true };
    if (full.ok && hasValidNickname(full.profile)) return full.profile;
  }

  const fresh = await raceFirestoreTimeout(
    loadUserProfileFresh(user.uid, user.email || "", { preferCacheFirst: true }),
    5000
  );
  if (fresh && hasValidNickname(fresh)) return fresh;

  if (cached && hasValidNickname(cached) && profileMatchesAuthUser(user, cached)) {
    return cached;
  }

  const optimistic = buildOptimisticProfileFromAuthUser(
    user,
    fast.profile || fresh || cached || {}
  );
  // 문서를 한 번도 읽지 못했으면(전부 시간 초과) 신규 가입 모달 대신 허브로 — 허브가 프로필을 다시 읽는다
  if (fast.timedOut && (!full || full.timedOut) && !fresh) {
    return { ...optimistic, __profileUnknown: true };
  }
  return optimistic;
}

/** Firestore·캐시 확인 후 허브 진입 또는 최초 가입 모달 */
async function finalizeLoginFlow(user) {
  if (!user) return;
  if (loginFlowInflight) return loginFlowInflight;

  loginFlowInflight = (async () => {
    setLoginBusy(true);
    try {
      const profile = await resolveStoredProfileForLogin(user);

      if (profile?.__profileUnknown) {
        const { __profileUnknown, ...rest } = profile;
        scheduleLoginProfileBackgroundSync(user);
        if (hasValidNickname(rest)) writeLoginProfileCache(user.uid, rest);
        redirectToHubImmediately();
        return;
      }

      if (hasValidNickname(profile)) {
        completeLoginWithProfile(user, profile);
        return;
      }

      openSignupModal(profile);
    } catch (err) {
      console.warn("[finalizeLoginFlow]", err);
      openSignupModal(buildOptimisticProfileFromAuthUser(user, readLoginProfileCache(user.uid) || {}));
    } finally {
      setLoginBusy(false);
      loginFlowInflight = null;
    }
  })();

  return loginFlowInflight;
}

async function login() {
  if (loginBusy) return;

  if (isGoogleOAuthLikelyBlockedBrowser()) {
    alert(
      "이 환경에서는 Google 로그인을 사용할 수 없습니다.\n\n" +
        "화면 안내에 따라 Chrome(Android) 또는 Safari(iPhone)로 이 페이지를 다시 열어 주세요."
    );
    return;
  }

  setLoginBusy(true);

  // 팝업 전에 await signOut 하면 iPhone Safari·PWA에서 "사용자가 누른 직후" 조건이 깨져
  // 팝업이 차단되고, 다른 도메인(firebaseapp.com) 리다이렉트로 넘어가 계정을 골라도
  // 로그인이 안 붙는 원인이 됐다. signInWithPopup 은 기존 로그인 사용자를 알아서 교체한다.

  if (shouldPreferGoogleRedirectOverPopup()) {
    try {
      markOAuthRedirectPending();
      await signInWithRedirect(auth, provider);
      return;
    } catch (redirectError) {
      console.error("login redirect (primary) error:", redirectError);
      setLoginBusy(false);
      alert(`로그인 이동 실패: ${redirectError?.code || ""} ${redirectError?.message || redirectError}`);
      return;
    }
  }

  try {
    const result = await signInWithPopup(auth, provider);
    loginSessionUid = result.user.uid;
    await finalizeLoginFlow(result.user);
  } catch (error) {
    console.error("login popup error:", error);

    const fallbackCodes = [
      "auth/popup-blocked",
      "auth/popup-closed-by-user",
      "auth/cancelled-popup-request",
      "auth/operation-not-supported-in-this-environment"
    ];

    if (fallbackCodes.includes(error?.code)) {
      try {
        markOAuthRedirectPending();
        await signInWithRedirect(auth, provider);
        return;
      } catch (redirectError) {
        console.error("login redirect error:", redirectError);
        setLoginBusy(false);
        alert(`로그인 실패: ${redirectError?.code || ""} ${redirectError?.message || redirectError}`);
        return;
      }
    }

    setLoginBusy(false);
    alert(`로그인 실패: ${error?.code || ""} ${error?.message || error}`);
  }
}

async function saveProfile() {
  try {
    const nickname = readCommittedNicknameInput(nicknameInput);
    const phone = String(phoneInput?.value || "").trim();

    if (!isValidNicknameLength(nickname)) {
      alert("닉네임은 2~7자로 입력해주세요.");
      return;
    }

    if (!auth.currentUser) {
      alert("로그인 정보가 없습니다. 다시 시도해주세요.");
      return;
    }

    setLoginBusy(true);

    const user = auth.currentUser;
    const uid = user.uid;
    const email = String(user.email || "").trim().toLowerCase();
    const userRef = doc(db, "users", uid);
    const existingSnap = await readUserDocSnapFromServer(uid);
    const prev = existingSnap.exists() ? existingSnap.data() || {} : {};
    const role = resolveStoredUserRole(email, prev);

    const profile = {
      email: user.email || "",
      nickname,
      phone,
      gender: selectedGender,
      photoURL: String(user.photoURL || "").trim(),
      role,
      accessCode: String(prev.accessCode || "").trim(),
      allowedEvents: prev.allowedEvents && typeof prev.allowedEvents === "object" ? prev.allowedEvents : {}
    };

    const writePayload = {
      ...profile,
      lastLogin: serverTimestamp()
    };

    if (existingSnap.exists()) {
      const { role: _role, accessCode: _accessCode, allowedEvents: _allowedEvents, ...selfFields } =
        writePayload;
      await updateDoc(userRef, selfFields);
    } else {
      await setDoc(
        userRef,
        {
          ...writePayload,
          createdAt: serverTimestamp()
        },
        { merge: true }
      );
    }

    writeLoginProfileCache(uid, profile);

    void syncUserDisplayNameAfterNicknameChange(uid, nickname).catch((syncErr) => {
      console.warn("[saveProfile] display name sync:", syncErr);
    });

    if (isAppDebugEnabled()) {
      console.debug("[PROFILE SAVED]", {
        uid: user.uid,
        email: user.email || "",
        role,
        nickname
      });
    }

    redirectToHubImmediately();
  } catch (error) {
    console.error("save profile error:", error);
    setLoginBusy(false);
    alert(`회원 정보 저장 실패: ${error?.message || error}`);
  }
}

function waitForSignedInUser(authInstance, timeoutMs) {
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => {
      try {
        unsub();
      } catch (_) {}
      resolve(authInstance.currentUser);
    }, timeoutMs);
    const unsub = onAuthStateChanged(authInstance, (u) => {
      if (!u) return;
      window.clearTimeout(timer);
      try {
        unsub();
      } catch (_) {}
      resolve(u);
    });
  });
}

async function consumeGoogleRedirectResult() {
  const expectedRedirect = isOAuthRedirectPending();
  try {
    let cred = null;
    try {
      cred = await getRedirectResult(auth);
    } catch (e) {
      const c = String(e?.code || "");
      if (c && c !== "auth/no-auth-event") throw e;
    }

    if (typeof auth.authStateReady === "function") {
      await auth.authStateReady();
    }

    let user = cred?.user || auth.currentUser;
    if (user) {
      clearOAuthRedirectPending();
      loginSessionUid = user.uid;
      await finalizeLoginFlow(user);
      return;
    }

    if (expectedRedirect) {
      user = await waitForSignedInUser(auth, 3000);
      clearOAuthRedirectPending();
      if (user) {
        loginSessionUid = user.uid;
        await finalizeLoginFlow(user);
      } else {
        setLoginBusy(false);
      }
    }
  } catch (error) {
    clearOAuthRedirectPending();
    setLoginBusy(false);
    const code = String(error?.code || "");
    if (!code || code === "auth/no-auth-event") return;
    console.error("redirect result error:", error);
    const hint =
      /disallowed|403|useragent/i.test(String(error?.message || "")) ||
      code === "auth/operation-not-allowed"
        ? "\n\nChrome 또는 Safari에서 다시 시도해 주세요. 카카오톡 등 인앱 브라우저는 사용할 수 없습니다."
        : "";
    alert(`로그인 처리 오류: ${code} ${error?.message || ""}${hint}`);
  }
}

void consumeGoogleRedirectResult();

onAuthStateChanged(auth, (user) => {
  if (!user) {
    loginSessionUid = "";
    loginFlowInflight = null;
    setLoginBusy(false);
    return;
  }

  if (signupModalOpen) return;
  if (isOAuthRedirectPending()) return;
  if (isSameAuthSession(loginSessionUid, user)) return;

  loginSessionUid = user.uid;
  void finalizeLoginFlow(user);
});

googleBtn?.addEventListener("click", login);
signupConfirm?.addEventListener("click", saveProfile);
