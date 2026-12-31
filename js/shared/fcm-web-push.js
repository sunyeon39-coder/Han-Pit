/**
 * Firebase Web Push (FCM) — 모바일 백그라운드 알림용.
 * - Android: Chrome에서 사이트 알림 허용 + 배터리 제한 완화 권장.
 * - iPhone: iOS 16.4+ Safari로 **홈 화면에 추가**한 웹앱에서만 푸시·백그라운드 알림.
 *   (일반 Safari 탭·iOS Chrome 탭은 Apple 정책상 FCM 웹 푸시 불가)
 */
import { db, getMessagingSafe } from "../firebase.js";
import { deleteToken, getToken, onMessage } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-messaging.js";
import {
  deleteField,
  doc,
  getDoc,
  serverTimestamp,
  setDoc
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";

export const FCM_VAPID_KEY =
  "BAZXsr3GQtq_nPLrF7C89mr3ejM7DbS-cBBfWNZzHfcHggNier7C2fbIG0uex3DZl8ykVxbqrli54cCdLkena94";

let foregroundBadgeListenerBound = false;

/**
 * 토큰 → users.fcmTokens 맵 키 (functions/push-common.js pushTokenKey 와 같아야 한다).
 * 예전엔 fcmToken 하나만 저장해 같은 계정의 기기가 둘 이상이면 마지막으로 연 기기만 알림을 받았다.
 */
export function pushTokenKey(token) {
  return "t_" + String(token || "").slice(-40).replace(/[^A-Za-z0-9_]/g, "_");
}

function pushDevicePlatform() {
  if (typeof navigator === "undefined") return "";
  const ua = navigator.userAgent || "";
  const os = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
    ? "ios"
    : /Android/i.test(ua) ? "android" : /Mac/i.test(ua) ? "mac" : /Win/i.test(ua) ? "windows" : "other";
  let standalone = false;
  try {
    standalone = navigator.standalone === true || window.matchMedia?.("(display-mode: standalone)")?.matches === true;
  } catch (_) {
    /* ignore */
  }
  return standalone ? `${os}-app` : os;
}
let messagingIdbRepairAttempted = false;

function isMessagingIdbNotFoundError(err) {
  const name = String(err?.name || "");
  const msg = String(err?.message || "");
  return name === "NotFoundError" && /object stores? was not found/i.test(msg);
}

function deleteIndexedDb(name = "") {
  const dbName = String(name || "").trim();
  if (!dbName || typeof indexedDB === "undefined") {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    try {
      const req = indexedDB.deleteDatabase(dbName);
      req.onsuccess = req.onerror = req.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });
}

/** FCM SDK 가 기대하는 object store 가 없을 때 — 손상된 messaging IDB 삭제 */
async function clearFirebaseMessagingIndexedDb() {
  const names = new Set([
    "firebase-messaging-database",
    "fcm_token_details_db",
    "firebase-installations-database"
  ]);
  if (typeof indexedDB?.databases === "function") {
    try {
      const list = await indexedDB.databases();
      for (const row of list || []) {
        const n = String(row?.name || "").trim();
        if (/firebase-messaging|fcm_token|firebase-installations/i.test(n)) {
          names.add(n);
        }
      }
    } catch (_) {
      /* ignore */
    }
  }
  await Promise.all([...names].map((name) => deleteIndexedDb(name)));
}

async function getFcmTokenWithIdbRepair(messaging, registration, vapidKey = FCM_VAPID_KEY) {
  const opts = { vapidKey, serviceWorkerRegistration: registration };
  try {
    return await getToken(messaging, opts);
  } catch (err) {
    if (!messagingIdbRepairAttempted && isMessagingIdbNotFoundError(err)) {
      messagingIdbRepairAttempted = true;
      await clearFirebaseMessagingIndexedDb();
      return await getToken(messaging, opts);
    }
    throw err;
  }
}

/**
 * 서버가 "등록 안 된 토큰"으로 표시한 것(users.fcmTokenDead)과 휴대폰에 남은 토큰이 같으면
 * 지우고 새 토큰을 받는다. getToken 은 휴대폰에 저장된 토큰을 그대로 돌려주기 때문에
 * 이걸 안 하면 죽은 토큰을 계속 다시 저장해 알림이 영영 안 간다.
 */
async function getFreshFcmToken(uid, messaging, registration, vapidKey = FCM_VAPID_KEY) {
  let token = await getFcmTokenWithIdbRepair(messaging, registration, vapidKey);
  if (!token || !uid) return token;
  let dead = "";
  let deadByKey = false;
  try {
    const snap = await getDoc(doc(db, "users", uid));
    dead = snap.exists() ? String(snap.get("fcmTokenDead") || "") : "";
    const deadMap = snap.exists() ? snap.get("fcmTokensDead") : null;
    deadByKey = !!(deadMap && typeof deadMap === "object" && deadMap[pushTokenKey(token)]);
  } catch (_) {
    return token;
  }
  if (!deadByKey && (!dead || dead !== token)) return token;
  const deadToken = token;
  try {
    await deleteToken(messaging);
  } catch (err) {
    console.debug("[fcm-web-push] deleteToken:", err);
  }
  try {
    const sub = await registration.pushManager?.getSubscription?.();
    await sub?.unsubscribe?.();
  } catch (_) {
    /* ignore */
  }
  token = await getFcmTokenWithIdbRepair(messaging, registration, vapidKey);
  return token && token !== dead && token !== deadToken ? token : "";
}

function resolveSeatNotifyTag(data = {}) {
  const explicit = String(data.notifyTag || "").trim();
  if (explicit) return explicit;
  const uid = String(data.uid || "").trim();
  if (uid) return `hanpit-seat-${uid}`;
  return "hanpit-seat";
}

/** Badging API 없는 Android Chrome 탭용 — 탭 제목에 읽지 않은 건수 표시 */
function captureDocumentTitleBadgeBaseOnce() {
  if (typeof document === "undefined" || globalThis.__hanPitTitleBadgeBase != null) return;
  const t = String(document.title || "").trim();
  globalThis.__hanPitTitleBadgeBase = t.replace(/^\(\d{1,2}\)\s+/, "").trim() || t;
}

export function syncDocumentTitleBadgeCount(n) {
  if (typeof document === "undefined") return;
  captureDocumentTitleBadgeBaseOnce();
  const base = globalThis.__hanPitTitleBadgeBase || document.title;
  if (!Number.isFinite(n) || n < 1) {
    document.title = base;
    return;
  }
  document.title = `(${Math.min(99, n)}) ${base}`;
}

export function clearDocumentTitleBadge() {
  if (typeof document === "undefined" || globalThis.__hanPitTitleBadgeBase == null) return;
  document.title = globalThis.__hanPitTitleBadgeBase;
}

function notifyIconUrl() {
  try {
    return new URL("./icons/icon-192.png", globalThis.location?.href || "").href;
  } catch (_) {
    return "";
  }
}

/** layout·hub·index 공통 — SW 경유 OS 알림 (백그라운드·숨김 탭 포함) */
export async function showSeatAssignedOsNotification({
  title = "Han Pit",
  body = "",
  targetUrl = "./global-layout.html",
  uid = "",
  tag = "",
  appBadgeCount = ""
} = {}) {
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return false;

  // 화면 안에서 띄우는 알림 글도 고른 언어로(서버 푸시는 이미 그 언어로 온다)
  const tr = typeof window !== "undefined" && typeof window.hanpitT === "function" ? window.hanpitT : (v) => v;
  title = tr(title);
  body = tr(body);
  const icon = notifyIconUrl();
  const notifyTag = String(tag || "").trim() || resolveSeatNotifyTag({ uid });
  const noteOpts = {
    body: body || "좌석이 배치되었습니다.",
    lang: (typeof window !== "undefined" && window.HANPIT_LANG) || "ko",
    tag: notifyTag,
    renotify: true,
    data: {
      targetUrl: String(targetUrl || "./global-layout.html").trim() || "./global-layout.html",
      appBadgeCount: appBadgeCount != null ? String(appBadgeCount) : ""
    },
    vibrate: [180, 80, 180]
  };
  if (icon) Object.assign(noteOpts, { icon, badge: icon });

  try {
    const reg = await getOrRegisterFcmServiceWorker();
    if (!reg) throw new Error("sw_unavailable");
    // 예전엔 SW 에 HAN_PIT_SHOW_NOTIFICATION 메시지도 보내고 여기서도 showNotification 을 호출해
    // 같은 알림이 두 번(renotify → 진동·소리 2회) 울렸다 — 페이지에서 한 번만 띄운다.
    await reg.showNotification(String(title || "Han Pit").trim() || "Han Pit", noteOpts);
    return true;
  } catch (e) {
    try {
      new Notification(String(title || "Han Pit").trim() || "Han Pit", noteOpts);
      return true;
    } catch (e2) {
      console.debug("[fcm-web-push] showSeatAssignedOsNotification:", e2);
      return false;
    }
  }
}

async function handleForegroundFcmPayload(payload) {
  const data = payload?.data || {};
  const raw = data.appBadgeCount;
  if (raw != null && raw !== "") {
    const n = parseInt(String(raw), 10);
    if (Number.isFinite(n) && n >= 1) {
      const capped = Math.min(99, n);
      if ("setAppBadge" in navigator) {
        void navigator.setAppBadge(capped).catch(() => {});
      }
      syncDocumentTitleBadgeCount(capped);
    }
  }

  const title = String(data.title || payload?.notification?.title || "").trim() || "Han Pit";
  const body = String(data.body || payload?.notification?.body || "").trim();
  if (!body && !data.targetUrl) return;
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;

  await showSeatAssignedOsNotification({
    title,
    body,
    targetUrl: data.targetUrl,
    uid: data.uid,
    tag: resolveSeatNotifyTag(data),
    appBadgeCount: data.appBadgeCount
  });
}

/** 앱이 켜져 있을 때 수신되는 FCM — 배지·탭 제목 + OS 알림(Android 포그라운드 등). */
export async function ensureForegroundFcmBadgeListener() {
  if (foregroundBadgeListenerBound || typeof window === "undefined") return;
  const messaging = await getMessagingSafe();
  if (!messaging) return;
  foregroundBadgeListenerBound = true;
  onMessage(messaging, (payload) => {
    void handleForegroundFcmPayload(payload);
  });
}

function isLikelyIosNonSafariBrowser() {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  const iOS =
    /iPad|iPhone|iPod/i.test(ua) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (!iOS) return false;
  return /CriOS|FxiOS|OPiOS|EdgiOS/i.test(ua);
}

/** FCM 토큰 발급·권한 요청까지 가능한 환경 (Notification API 포함). */
export function isWebPushEnvironmentOk() {
  if (typeof window === "undefined") return false;
  if (!window.isSecureContext) return false;
  if (!("serviceWorker" in navigator)) return false;
  if (!("Notification" in window)) return false;
  return true;
}

/**
 * 알림 버튼을 보여줄지 여부. iOS Safari 일반 탭에는 `Notification`이 없어도
 * 서비스워커+HTTPS이면 버튼을 노출하고, 탭 시 홈 화면 추가 안내로 유도한다.
 */
export function isWebPushUiOfferable() {
  if (typeof window === "undefined") return false;
  if (!window.isSecureContext) return false;
  if (!("serviceWorker" in navigator)) return false;
  return true;
}

/**
 * @param {{ ok: boolean, reason?: string }} r
 */
export function alertFcmRegistrationResult(r) {
  if (!r) return;
  if (r.ok) {
    alert("백그라운드 알림이 켜졌습니다.");
    return;
  }
  if (r.reason === "denied") {
    alert("알림이 차단되어 있습니다. 기기 설정에서 이 브라우저의 알림을 허용해 주세요.");
    return;
  }
  if (r.reason === "not_granted") {
    alert("알림 권한을 허용해 주세요.");
    return;
  }
  if (r.reason === "no_notification_api") {
    alert(
      "이 탭에서는 웹 알림을 켤 수 없습니다. iPhone·iPad Safari에서는 공유(□↑) → 「홈 화면에 추가」로 설치한 뒤, 홈 화면 아이콘으로 연 앱에서 다시 「알림 켜기」를 눌러 주세요. (iOS 16.4 이상) 카카오톡·라인 등 인앱 브라우저는 Safari 또는 Chrome으로 열어 주세요."
    );
    return;
  }
  if (r.reason === "unsupported") {
    alert("이 환경에서는 웹 푸시를 사용할 수 없습니다. (HTTPS 또는 localhost 필요)");
    return;
  }
  if (r.reason === "no_messaging") {
    if (isLikelyIosNonSafariBrowser()) {
      alert(
        "iPhone·iPad의 Chrome 등 서드파티 브라우저는 Apple 정책으로 웹 푸시(FCM)를 사용할 수 없습니다.\n\n**Safari**로 이 사이트를 연 뒤, 공유(□↑) → 「홈 화면에 추가」로 설치하고, 홈 화면 아이콘에서 「알림 켜기」를 다시 눌러 주세요."
      );
    } else {
      alert(
        "이 브라우저에서는 Firebase 웹 푸시를 지원하지 않습니다. Chrome·Edge 최신 버전 또는 iPhone Safari(홈 화면 웹앱 권장)에서 다시 시도해 주세요."
      );
    }
    return;
  }
  if (r.reason === "no_token") {
    alert(
      "푸시 등록 토큰을 받지 못했습니다. iPhone은 Safari에서 홈 화면에 추가한 뒤 다시 시도하거나, 잠시 후 같은 버튼을 한 번 더 눌러 주세요."
    );
    return;
  }
  if (r.reason === "error") {
    const code = r.error && typeof r.error === "object" ? r.error.code : "";
    const hint =
      isLikelyIosNonSafariBrowser() || /ios|unsupported-browser|messaging/i.test(String(code))
        ? " iPhone Chrome이 아니라 Safari(또는 홈 화면 웹앱)에서 시도해 주세요."
        : "";
    alert(`알림 등록 중 오류가 발생했습니다.${hint} 잠시 후 다시 시도해 주세요.`);
    return;
  }
  alert("알림 설정에 실패했습니다. 잠시 후 다시 시도해 주세요.");
}

/** 이 기기가 마지막으로 어느 계정에 어떤 토큰을 저장했는지 — 로그아웃 때 그 계정 목록에서 이 기기를 뺀다 */
const PUSH_DEVICE_STORE_KEY = "hanpit_push_device_v1";

/**
 * 로그아웃 — 이 기기 토큰을 그 계정의 기기 목록에서 뺀다. 안 그러면 같은 휴대폰으로 다른 계정에
 * 로그인해도 예전 계정 알림까지 계속 온다(공용 휴대폰). 실패해도 로그아웃은 막지 않는다.
 */
export async function forgetThisDevicePushToken(uid) {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(PUSH_DEVICE_STORE_KEY) || "null");
  } catch (_) {
    saved = null;
  }
  if (!uid || !saved || saved.uid !== uid || !saved.token) return;
  try {
    const ref = doc(db, "users", uid);
    const snap = await getDoc(ref);
    const patch = { fcmTokens: { [pushTokenKey(saved.token)]: deleteField() } };
    if (snap.exists() && String(snap.get("fcmToken") || "") === saved.token) patch.fcmToken = "";
    await setDoc(ref, patch, { merge: true });
    localStorage.removeItem(PUSH_DEVICE_STORE_KEY);
  } catch (err) {
    console.debug("[fcm-web-push] forgetThisDevicePushToken:", err);
  }
}

export async function saveUserFcmToken(uid, token) {
  if (!uid || !token) return;
  await setDoc(
    doc(db, "users", uid),
    {
      // 마지막으로 연 기기 (예전 코드 호환) + 기기별 목록 — 서버는 최근 기기 여러 대에 모두 보낸다
      fcmToken: token,
      fcmTokens: { [pushTokenKey(token)]: { token, at: Date.now(), platform: pushDevicePlatform() } },
      // 푸시 문구 언어(화면에서 고른 언어 — js/shared/i18n.js)
      lang: (typeof window !== "undefined" && window.HANPIT_LANG) || "ko",
      updatedAtServer: serverTimestamp()
    },
    { merge: true }
  );
  try {
    localStorage.setItem(PUSH_DEVICE_STORE_KEY, JSON.stringify({ uid, token }));
  } catch (_) {
    /* ignore */
  }
}

/**
 * 권한이 이미 granted 인 경우 토큰만 갱신해 Firestore에 저장 (무음).
 */
export async function getOrRegisterFcmServiceWorker() {
  try {
    let registration = await navigator.serviceWorker.getRegistration();
    if (!registration) {
      registration = await navigator.serviceWorker.register("./firebase-messaging-sw.js", {
        scope: "./"
      });
    }
    await navigator.serviceWorker.ready;
    return registration;
  } catch (err) {
    console.debug("[fcm-web-push] getOrRegisterFcmServiceWorker:", err);
    return null;
  }
}

export async function refreshFcmTokenIfGranted(uid) {
  if (!uid || !isWebPushEnvironmentOk()) return;
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;

  try {
    const messaging = await getMessagingSafe();
    if (!messaging) return;

    const registration = await getOrRegisterFcmServiceWorker();
    if (!registration) return;

    const token = await getFreshFcmToken(uid, messaging, registration);
    if (token) {
      await saveUserFcmToken(uid, token);
      void ensureForegroundFcmBadgeListener();
    }
  } catch (err) {
    console.debug("[fcm-web-push] refreshFcmTokenIfGranted:", err);
  }
}

/** 로그인·허브 진입 시 FCM 토큰·포그라운드 리스너를 안정적으로 준비 (Firestore 부트와 경쟁하지 않도록 지연) */
export function bootstrapAppPush(uid) {
  if (!uid) return;
  void ensureForegroundFcmBadgeListener();
  const run = () => {
    void refreshFcmTokenIfGranted(uid);
  };
  if (typeof requestIdleCallback === "function") {
    requestIdleCallback(run, { timeout: 6000 });
  } else {
    setTimeout(run, 2500);
  }
}

/**
 * 알림 권한 요청(필요 시) → SW 등록 → FCM 토큰 발급 → users 문서에 저장.
 * iOS Safari 는 사용자 탭(제스처) 안에서 호출하는 것이 안전합니다.
 */
export async function registerFcmWebPushAndSave(uid, vapidKey = FCM_VAPID_KEY) {
  if (!uid) return { ok: false, reason: "no_uid" };
  if (!isWebPushUiOfferable()) return { ok: false, reason: "unsupported" };
  if (!("Notification" in window)) return { ok: false, reason: "no_notification_api" };

  if (Notification.permission === "denied") {
    return { ok: false, reason: "denied" };
  }

  /**
   * iOS Safari / 홈 화면 웹앱: 알림 권한 요청은 사용자 탭(제스처)과 같은 짧은
   * 호출 체인에 있어야 하므로, 어떤 await(getMessaging 등)보다 먼저 처리한다.
   */
  let permission = Notification.permission;
  if (permission === "default") {
    permission = await Notification.requestPermission();
  }
  if (permission !== "granted") {
    return { ok: false, reason: "not_granted" };
  }

  try {
    const messaging = await getMessagingSafe();
    if (!messaging) return { ok: false, reason: "no_messaging" };

    const registration = await getOrRegisterFcmServiceWorker();
    if (!registration) return { ok: false, reason: "no_sw" };

    const token = await getFreshFcmToken(uid, messaging, registration, vapidKey);
    if (!token) return { ok: false, reason: "no_token" };

    await saveUserFcmToken(uid, token);
    void ensureForegroundFcmBadgeListener();
    return { ok: true, token };
  } catch (err) {
    console.error("[fcm-web-push] registerFcmWebPushAndSave:", err);
    return { ok: false, reason: "error", error: err };
  }
}

/**
 * @param {HTMLButtonElement | null} button
 * @param {string} [uid]
 */
export function syncPushOfferButton(button, uid) {
  if (!button) return;
  if (!uid || !isWebPushUiOfferable()) {
    button.classList.add("hidden");
    return;
  }
  button.classList.remove("hidden");

  if (!("Notification" in window)) {
    button.textContent = "알림 켜기";
    button.disabled = false;
    button.title =
      "iPhone·iPad Safari 일반 탭에는 알림이 비활성화됩니다. 공유 → 홈 화면에 추가 후 아이콘으로 다시 열어 주세요. (iOS 16.4+)";
    return;
  }

  const p = Notification.permission;
  if (p === "granted") {
    button.textContent = "알림 켜짐";
    button.disabled = true;
    button.title =
      "백그라운드 푸시가 켜져 있습니다. iPhone은 Safari에서 홈 화면에 추가하면 더 안정적입니다 (iOS 16.4+).";
  } else if (p === "denied") {
    button.textContent = "알림 차단됨";
    button.disabled = true;
    button.title = "브라우저 또는 기기 설정에서 이 사이트의 알림을 허용해 주세요.";
  } else {
    button.textContent = "알림 켜기";
    button.disabled = false;
    button.title =
      "앱을 나가 있어도 좌석 배정 등 알림을 받습니다. (Android·iPhone 지원, iPhone은 홈 화면 추가 권장)";
  }
}
