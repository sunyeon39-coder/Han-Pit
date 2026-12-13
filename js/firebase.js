import { initializeApp, onLog } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js";
import { getAuth, connectAuthEmulator } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";
import {
  initializeFirestore,
  memoryLocalCache,
  persistentLocalCache,
  persistentMultipleTabManager,
  persistentSingleTabManager,
  connectFirestoreEmulator
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import {
  getMessaging,
  isSupported
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-messaging.js";
import { installFirestoreFatalRecovery, shouldUseMemoryFirestoreCache } from "./shared/firestore-fatal-recovery.js";
import {
  isEmulatorMode,
  EMULATOR_HOST,
  EMULATOR_AUTH_PORT,
  EMULATOR_FIRESTORE_PORT
} from "./dev/emulator-mode.js";

/** 이 Mac 의 로컬 테스트 환경(에뮬레이터)으로 연결할지 — 실제 사이트에서는 항상 false */
export const USING_EMULATOR = isEmulatorMode();

const firebaseConfig = {
  apiKey: "AIzaSyD6KXHIf1aaSDjbhHo8VtzbeMcaDIMP4SA",
  // 앱과 같은 도메인으로 로그인 처리 — firebaseapp.com(다른 도메인)을 거치면 Safari·Chrome의
  // 저장소 분리 때문에 계정을 골라도 로그인이 안 붙는 경우가 많았다.
  // Google OAuth 클라이언트 승인 리디렉션 URI: https://hanagency-c2c0e.web.app/__/auth/handler
  authDomain: "hanagency-c2c0e.web.app",
  // 로컬 테스트 환경은 실제 서버와 절대 섞이지 않게 가짜(demo-) 프로젝트로 연결
  projectId: USING_EMULATOR ? "demo-hanpit" : "hanagency-c2c0e",
  storageBucket: "hanagency-c2c0e.firebasestorage.app",
  messagingSenderId: "238155510408",
  appId: "1:238155510408:web:fbb571710c94d3fbb0e53d",
  measurementId: "G-N6FMJD2EHZ"
};

const app = initializeApp(firebaseConfig);

function isSafariLikeBrowser() {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  const ios =
    /iPad|iPhone|iPod/i.test(ua) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (ios) return true;
  return /Safari/i.test(ua) && !/Chrome|Chromium|CriOS|Edg|OPR|Firefox|FxiOS/i.test(ua);
}

function isStandalonePwa() {
  if (typeof window === "undefined") return false;
  try {
    return (
      window.matchMedia?.("(display-mode: standalone)")?.matches === true ||
      window.navigator?.standalone === true
    );
  } catch {
    return false;
  }
}

/** WebKit(iPhone·iPad 의 모든 브라우저·PWA, macOS Safari) — Android/PC Chrome PWA 는 제외 */
export function isSafariLikeFirestoreClient() {
  return isSafariLikeBrowser();
}

/**
 * Safari·iOS PWA WebChannel: fetch streams / hanging GET 이 끊길 때
 * "XMLHttpRequest … due to access control checks" 가 콘솔에 남을 수 있습니다.
 * IndexedDB 캐시 + long-polling 고정 + useFetchStreams false 로 완화합니다.
 *
 * 웹에서는 enableNetwork/disableNetwork 토글 시 "Target ID already exists" 가
 * 발생하므로 사용하지 않습니다 (Firebase 지원팀 권고).
 */
// iPhone 홈 화면 PWA 는 Safari 와 저장소가 분리된 창 하나뿐 — multi-tab 매니저는 백그라운드에서
// 얼어붙은 이전 페이지가 IndexedDB primary lease 를 쥐고 있으면 복귀 후 읽기·쓰기가 멈추는
// (연결 새로고침 배너) 원인이 된다. 단일 탭 매니저 + forceOwnership 으로 새 페이지가 항상 소유권을 가져간다.
// (Android/PC PWA 는 브라우저 탭과 저장소를 공유하므로 multi-tab 유지)
// "INTERNAL ASSERTION FAILED" 가 새로고침 후에도 반복된 기기는 잠시 IndexedDB 캐시 대신 메모리 캐시
// (shared/firestore-fatal-recovery.js) — 첫 로딩이 조금 느릴 뿐 동작은 같다.
const firestoreSettings = {
  localCache: shouldUseMemoryFirestoreCache()
    ? memoryLocalCache()
    : persistentLocalCache({
        tabManager: isStandalonePwa() && isSafariLikeBrowser()
          ? persistentSingleTabManager({ forceOwnership: true })
          : persistentMultipleTabManager()
      }),
  // WebChannel 스트림이 끊기면 읽기가 영원히 pending — 자동 long-polling 전환
  experimentalAutoDetectLongPolling: true
};
if (isSafariLikeFirestoreClient()) {
  Object.assign(firestoreSettings, {
    experimentalForceLongPolling: true,
    experimentalAutoDetectLongPolling: false,
    useFetchStreams: false,
    experimentalLongPollingOptions: {
      timeoutSeconds: 30
    }
  });
}

export const db = initializeFirestore(app, firestoreSettings);
if (USING_EMULATOR) connectFirestoreEmulator(db, EMULATOR_HOST, EMULATOR_FIRESTORE_PORT);
installFirestoreFatalRecovery(onLog);

// 뒤로가기 캐시(bfcache)로 되살아난 페이지는 위 forceOwnership 으로 캐시 소유권을 이미 넘겨준 상태 —
// 그대로 쓰면 Firestore 가 멈추므로 새로 불러온다.
if (isStandalonePwa() && isSafariLikeBrowser()) {
  window.addEventListener("pageshow", (ev) => {
    if (ev.persisted) location.reload();
  });
}

export { app };
export const auth = getAuth(app);
if (USING_EMULATOR) {
  connectAuthEmulator(auth, `http://${EMULATOR_HOST}:${EMULATOR_AUTH_PORT}`, { disableWarnings: true });
  void import("./dev/emulator-login.js").then((m) => m.runEmulatorLoginFromUrl(auth));
}

export async function getMessagingSafe() {
  if (USING_EMULATOR) return null; // 로컬 테스트 환경에서는 실제 푸시 서버에 등록하지 않는다
  try {
    const supported = await isSupported();
    if (!supported) return null;
    return getMessaging(app);
  } catch (err) {
    console.error("getMessagingSafe error:", err);
    return null;
  }
}
