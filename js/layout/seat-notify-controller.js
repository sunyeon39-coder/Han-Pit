import { holdAlertAudioSession, playIosMediaBeep } from "../shared/alert-audio-session.js";
import { escapeHtml } from "../shared/dom-utils.js";
import { buildSeatAssignedNotifyMessage } from "../shared/seat-notification-label.js";
import {
  buildOptimisticSeatAlertKey,
  markOptimisticSeatAlertShown,
  shouldSkipSeatNotificationSnapshotAfterOptimistic,
  shouldUseOptimisticSeatAlertOnMobile,
  wasOptimisticSeatAlertShown
} from "../shared/optimistic-seat-assigned-notify.js";
import {
  buildSeatNotifyTag,
  isStaleSeatNotification,
  isSeatNotificationPastSettleWindow,
  seatNotificationDelayMs,
  SEAT_SWAP_SETTLE_MS
} from "../shared/seat-notification-push.js";
import { db, getMessagingSafe } from "../firebase.js";
import {
  FCM_VAPID_KEY,
  getOrRegisterFcmServiceWorker,
  saveUserFcmToken as saveUserFcmTokenShared
} from "../shared/fcm-web-push.js";
import { doc, getDoc, onSnapshot } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { getToken } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-messaging.js";

import { playChime } from "../shared/alert-chime.js";
/**
 * 레이아웃 페이지: 좌석 배치 알림(오버레이·반복 비프·브라우저 알림) 및
 * layout_notifications 스냅샷 구독을 한곳에서 관리합니다.
 */
export function createLayoutSeatNotifyController({
  soundEnabledKey,
  alertVolume,
  vapidKey,
  getCurrentUser,
  acknowledgeNotification
}) {
  let myNotificationRef = null;
  let stopMyNotificationWatch = null;

  let audioUnlocked = false;
  let audioRepeatTimer = null;
  let audioCtx = null;
  let soundPromptShown = false;
  let activeNotificationId = "";
  let pendingRevealTimer = null;
  let pendingSettleTimer = null;

  function hasSavedSoundPreference() {
    try {
      return localStorage.getItem(soundEnabledKey) === "1";
    } catch {
      return false;
    }
  }

  function saveSoundPreference(enabled) {
    try {
      if (enabled) {
        localStorage.setItem(soundEnabledKey, "1");
      } else {
        localStorage.removeItem(soundEnabledKey);
      }
    } catch (err) {
      console.error("saveSoundPreference error:", err);
    }
  }

  function ensureAudioContext() {
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;

      if (!audioCtx) {
        audioCtx = new AudioCtx();
      }

      return audioCtx;
    } catch (err) {
      console.error("ensureAudioContext error:", err);
      return null;
    }
  }

  async function unlockAudio() {
    if (audioUnlocked) return true;

    const ctx = ensureAudioContext();
    if (!ctx) {
      audioUnlocked = true;
      return true;
    }

    try {
      if (ctx.state === "suspended") {
        await ctx.resume();
      }

      const gain = ctx.createGain();
      gain.gain.value = 0.0001;
      gain.connect(ctx.destination);

      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.value = 880;
      osc.connect(gain);
      osc.start();
      osc.stop(ctx.currentTime + 0.02);

      audioUnlocked = true;
      return true;
    } catch (err) {
      console.error("unlockAudio error:", err);
      return false;
    }
  }

  function playBeep() {
    if (playIosMediaBeep("seat")) return true;
    holdAlertAudioSession();
    const ctx = ensureAudioContext();
    if (!ctx) return false;

    try {
      playChime(ctx, "seat", Math.max(0.9, Number(alertVolume) || 0));
      return true;
    } catch (err) {
      console.error("playBeep error:", err);
      return false;
    }
  }

  async function playAlertSound() {
    const ok = await unlockAudio();
    if (!ok) return false;
    return playBeep();
  }

  async function enableSound() {
    const ok = await unlockAudio();
    if (ok) {
      saveSoundPreference(true);
      hideSoundPrompt();
      await playAlertSound();
    }
    return ok;
  }

  /** 배치 알림 진동 — 소리와 함께 (미지원 브라우저/데스크톱에서는 무시됨) */
  const SEAT_ALERT_VIBRATE_PATTERN = [400, 200, 400];
  function pulseSeatAlertVibration() {
    try {
      navigator.vibrate?.(SEAT_ALERT_VIBRATE_PATTERN);
    } catch {
      /* noop */
    }
  }
  function stopSeatAlertVibration() {
    try {
      navigator.vibrate?.(0);
    } catch {
      /* noop */
    }
  }

  function stopAlertSoundLoop() {
    if (audioRepeatTimer) {
      clearInterval(audioRepeatTimer);
      audioRepeatTimer = null;
    }
    stopSeatAlertVibration();
  }

  async function startAlertSoundLoop() {
    // 예전엔 「알림 소리 활성화」를 한 번 눌러야만 소리가 났는데, 통합 배치도에는 그 안내가
    // 뜨지 않아 근무자 대부분이 무음이었다. 호출 알림(dealer-call.js)처럼 항상 울린다
    // (오디오 잠금 해제는 alert-audio-session.js 가 첫 터치 때 해 둔다).
    await playAlertSound();
    stopAlertSoundLoop();
    pulseSeatAlertVibration();
    audioRepeatTimer = setInterval(() => {
      void playAlertSound();
      pulseSeatAlertVibration();
    }, 1000);
  }

  function ensureOverlayRoot() {
    let root = document.getElementById("overlayRoot");
    if (!root) {
      root = document.createElement("div");
      root.id = "overlayRoot";
      document.body.appendChild(root);
    }
    return root;
  }

  function showSoundPrompt() {
    if (document.getElementById("soundPromptOverlay")) return;

    const root = ensureOverlayRoot();
    const overlay = document.createElement("div");
    overlay.id = "soundPromptOverlay";
    overlay.className = "modal-overlay sound-overlay";
    overlay.style.position = "fixed";
    overlay.style.inset = "0";
    overlay.style.zIndex = "99999";
    overlay.style.background = "rgba(7, 13, 25, 0.72)";
    overlay.style.display = "flex";
    overlay.style.alignItems = "center";
    overlay.style.justifyContent = "center";
    overlay.style.padding = "16px";
    overlay.innerHTML = `
      <div class="modal-card sound-card">
        <div class="modal-title">알림 소리 활성화</div>
        <div class="modal-actions">
          <button id="soundEnableBtn" class="btn primary">활성화</button>
          <button id="soundCloseBtn" class="btn">닫기</button>
        </div>
      </div>
    `;
    root.appendChild(overlay);

    document.getElementById("soundEnableBtn")?.addEventListener("click", async () => {
      const ok = await enableSound();
      if (!ok) {
        alert("브라우저에서 사운드 활성화에 실패했습니다. 다시 눌러주세요.");
      }
    });

    document.getElementById("soundCloseBtn")?.addEventListener("click", () => {
      hideSoundPrompt();
    });
  }

  function hideSoundPrompt() {
    document.getElementById("soundPromptOverlay")?.remove();
  }

  function showSeatAlert(message, meta = {}) {
    hideSeatAlert();

    const root = ensureOverlayRoot();
    const overlay = document.createElement("div");
    overlay.id = "seatAlertOverlay";
    overlay.className = "modal-backdrop show";

    const targetUrl = String(meta.targetUrl || "").trim();
    // QR 착석 확인이 켜진 대회면 알림 창에서 바로 테이블 QR 을 찍을 수 있게 (global-layout/app.js 가 켬)
    const showQr = typeof window.hanPitSeatQrAvailable === "function" && window.hanPitSeatQrAvailable() === true;

    overlay.innerHTML = `
    <div class="modal-card">
      <h2>배치 알림</h2>
      <p id="layoutSeatAlertMessage" style="line-height:1.6; margin:0 0 18px;">${escapeHtml(message || "Seat에 배치되었습니다.")}</p>

      <div class="modal-actions">
        ${
          targetUrl
            ? `<button id="seatAlertMoveBtn" class="btn primary">이동</button>`
            : ``
        }
        ${showQr ? `<button id="seatAlertQrBtn" class="btn primary">QR 찍기</button>` : ``}
        <button id="seatAlertAcknowledgeBtn" class="btn ghost">확인</button>
      </div>
    </div>
  `;
    root.appendChild(overlay);

    const ackBtn = document.getElementById("seatAlertAcknowledgeBtn");
    const moveBtn = document.getElementById("seatAlertMoveBtn");

    ackBtn?.addEventListener("click", async () => {
      clearPendingSettleTimer();
      stopAlertSoundLoop();
      hideSeatAlert();
      await acknowledgeNotification();
    });

    document.getElementById("seatAlertQrBtn")?.addEventListener("click", async () => {
      clearPendingSettleTimer();
      stopAlertSoundLoop();
      hideSeatAlert();
      window.hanPitOpenSeatQrScanner?.();
      await acknowledgeNotification();
    });

    moveBtn?.addEventListener("click", () => {
      stopAlertSoundLoop();
      location.href = targetUrl;
    });

    // 모달이 뜨는 순간 최소 한 번은 진동 (소리 미설정 사용자도 체감되도록)
    pulseSeatAlertVibration();
    void startAlertSoundLoop();
  }

  function showBrowserNotification(title, body = "", uid = "") {
    try {
      if (!("Notification" in window)) return;
      if (Notification.permission !== "granted") return;
      // 화면을 보고 있으면 알림 창·소리로 충분하고, 같은 때 FCM 포그라운드 처리(fcm-web-push.js)도
      // 시스템 알림을 띄우므로 여기서 또 띄우면 두 번 울린다 — 숨겨진 탭일 때만 띄운다.
      if (document.visibilityState === "visible") return;

      const user = getCurrentUser();
      const tag = buildSeatNotifyTag(uid || user?.uid || "");

      const tr = typeof window.hanpitT === "function" ? window.hanpitT : (v) => v;
      title = tr(title);
      const opts = {
        body: tr(body),
        tag,
        renotify: true,
        lang: window.HANPIT_LANG || "ko",
        icon: "./icons/icon-192.png",
        vibrate: [180, 80, 180]
      };
      // 안드로이드 Chrome·아이폰 홈 화면 앱은 new Notification() 이 막혀 있다 → 서비스 워커로 띄운다
      const viaSw = navigator.serviceWorker?.getRegistration?.();
      if (viaSw) {
        void viaSw
          .then((reg) => {
            if (reg?.showNotification) return reg.showNotification(title, opts);
            new Notification(title, opts);
          })
          .catch((err) => console.warn("showBrowserNotification:", err));
        return;
      }
      new Notification(title, opts);
    } catch (err) {
      console.error("showBrowserNotification error:", err);
    }
  }

  function hideSeatAlert() {
    const existed = document.getElementById("seatAlertOverlay");
    existed?.remove();
    if (existed) stopSeatAlertVibration();
  }

  function clearPendingRevealTimer() {
    if (pendingRevealTimer) {
      clearTimeout(pendingRevealTimer);
      pendingRevealTimer = null;
    }
  }

  function clearPendingSettleTimer() {
    if (pendingSettleTimer) {
      clearTimeout(pendingSettleTimer);
      pendingSettleTimer = null;
    }
  }

  function resetSeatNotificationUi() {
    clearPendingRevealTimer();
    clearPendingSettleTimer();
    hideSeatAlert();
    stopAlertSoundLoop();
    activeNotificationId = "";
  }

  /** 확인 없이도 UI만 닫는다(activeNotificationId는 유지 — 같은 알림이 다시 뜨지 않도록) */
  function dismissSeatAlertUi() {
    clearPendingSettleTimer();
    stopAlertSoundLoop();
    hideSeatAlert();
  }

  /** 모달이 뜬 뒤, 교대 구간(SEAT_SWAP_SETTLE_MS)이 끝나면 확인 없이도 자동으로 닫는다 */
  function scheduleAutoDismiss(data) {
    clearPendingSettleTimer();
    if (isSeatNotificationPastSettleWindow(data)) {
      dismissSeatAlertUi();
      return;
    }
    const createdMs = Number(data.createdAt);
    if (!Number.isFinite(createdMs) || createdMs <= 0) return;
    const remaining = createdMs + SEAT_SWAP_SETTLE_MS - Date.now();
    pendingSettleTimer = setTimeout(() => {
      pendingSettleTimer = null;
      dismissSeatAlertUi();
    }, Math.max(0, remaining) + 250);
  }

  function showOptimisticSeatAssignedAlert({
    uid = "",
    eventId = "",
    boxId = "",
    seatId = "",
    seatLabel = "",
    eventTitle = "",
    targetUrl = ""
  } = {}) {
    if (!shouldUseOptimisticSeatAlertOnMobile()) return false;

    const user = getCurrentUser();
    const myUid = String(user?.uid || "").trim();
    const assigneeUid = String(uid || "").trim();
    if (!myUid || !assigneeUid || assigneeUid !== myUid) return false;

    const sid = String(seatId || "").trim();
    if (!sid) return false;

    const ev = String(eventId || "").trim();
    const bx = String(boxId || "").trim();
    const optKey = buildOptimisticSeatAlertKey({ uid: myUid, eventId: ev, boxId: bx, seatId: sid });
    if (wasOptimisticSeatAlertShown(optKey) || activeNotificationId === optKey) return false;

    markOptimisticSeatAlertShown(optKey);
    activeNotificationId = optKey;

    const msg = buildSeatAssignedNotifyMessage({
      eventId: ev,
      eventTitle,
      cardId: eventTitle,
      seatLabel
    });

    showSeatAlert(msg, {
      eventTitle,
      seatLabel,
      targetUrl
    });
    showBrowserNotification("배치 알림", msg, myUid);
    // 본인이 직접 배치한 경우(낙관적 알림) — layout_notifications 쪽 스냅샷은
    // shouldSkipSeatNotificationSnapshotAfterOptimistic 로 건너뛰어 scheduleAutoDismiss가
    // 안 걸리므로, 여기서 직접 걸어줘야 10분 뒤 자동으로 닫힌다.
    scheduleAutoDismiss({ createdAt: Date.now() });
    return true;
  }

  function applySeatNotificationSnapshot(snap) {
    clearPendingRevealTimer();

    const user = getCurrentUser();
    if (!user) {
      resetSeatNotificationUi();
      return;
    }

    if (!snap.exists()) {
      resetSeatNotificationUi();
      return;
    }

    const data = snap.data() || {};

    const shouldShow =
      String(data.type || "").trim() === "seat_assigned" && data.acknowledged !== true;

    if (!shouldShow) {
      resetSeatNotificationUi();
      return;
    }

    if (isStaleSeatNotification(Number(data.createdAt))) {
      resetSeatNotificationUi();
      return;
    }

    // notifyAt(교대 공개 시점, REVEAL) 전에는 아직 보여주지 않는다 — 그 시점에 다시 확인.
    const delayMs = seatNotificationDelayMs(data);
    if (delayMs > 0) {
      // 앞 배치 알림 창이 떠 있는 채로 새 배치(공개 전)가 오면, 옛 Seat 이 계속 보이지 않게 닫는다
      if (activeNotificationId) {
        clearPendingSettleTimer();
        stopAlertSoundLoop();
        hideSeatAlert();
        activeNotificationId = "";
      }
      pendingRevealTimer = setTimeout(() => {
        pendingRevealTimer = null;
        void showPendingSeatNotificationOnce();
      }, delayMs + 250);
      return;
    }

    const notificationKey = [
      user.uid || "",
      data.createdAt || "",
      data.seatId || "",
      data.eventId || "",
      data.boxId || ""
    ].join("__");

    if (activeNotificationId === notificationKey) return;

    if (
      shouldSkipSeatNotificationSnapshotAfterOptimistic({
        activeNotificationId,
        uid: user.uid,
        eventId: data.eventId,
        boxId: data.boxId,
        seatId: data.seatId
      })
    ) {
      activeNotificationId = notificationKey;
      return;
    }

    activeNotificationId = notificationKey;

    const msg = buildSeatAssignedNotifyMessage({
      eventId: data.eventId,
      eventTitle: data.eventTitle,
      seatLabel: data.seatLabel
    });

    showSeatAlert(msg, {
      eventTitle: data.eventTitle || "",
      seatLabel: data.seatLabel || "",
      targetUrl: data.targetUrl || ""
    });

    /* Android 등: 탭이 보이는 동안(document.hidden=false)에는 이전에 OS 알림을 생략해
       소리·오버레이만 있었음. FCM과 동일 tag 로 한 번만 머물도록 시스템 트레이에도 표시. */
    showBrowserNotification("배치 알림", msg, user.uid);
    scheduleAutoDismiss(data);
  }

  async function showPendingSeatNotificationOnce() {
    const user = getCurrentUser();
    if (!user) {
      resetSeatNotificationUi();
      return;
    }

    try {
      const ref = doc(db, "layout_notifications", user.uid);
      const snap = await getDoc(ref);
      applySeatNotificationSnapshot(snap);
    } catch (err) {
      console.error("showPendingSeatNotificationOnce error:", err);
    }
  }

  function bindMyNotificationWatch() {
    if (stopMyNotificationWatch) {
      stopMyNotificationWatch();
      stopMyNotificationWatch = null;
    }

    const user = getCurrentUser();
    if (!user) {
      myNotificationRef = null;
      resetSeatNotificationUi();
      return;
    }

    myNotificationRef = doc(db, "layout_notifications", user.uid);

    stopMyNotificationWatch = onSnapshot(
      myNotificationRef,
      (snap) => {
        applySeatNotificationSnapshot(snap);
      },
      (err) => {
        console.error("bindMyNotificationWatch error:", err);
      }
    );
  }

  function stopNotificationWatch() {
    if (stopMyNotificationWatch) {
      stopMyNotificationWatch();
      stopMyNotificationWatch = null;
    }
    myNotificationRef = null;
    clearPendingRevealTimer();
    clearPendingSettleTimer();
  }

  function maybePromptInitialSound({ isAdminUser }) {
    if (!isAdminUser && !audioUnlocked && !soundPromptShown && !hasSavedSoundPreference()) {
      soundPromptShown = true;
      showSoundPrompt();
    }
  }

  return {
    unlockAudio,
    maybePromptInitialSound,
    bindMyNotificationWatch,
    showPendingSeatNotificationOnce,
    showOptimisticSeatAssignedAlert,
    resetSeatNotificationUi,
    stopNotificationWatch
  };
}

/** 레이아웃에서 푸시 토큰만 발급할 때 (저장은 saveLayoutPushToken). */
export async function registerLayoutPushIfPossible(vapidKey = FCM_VAPID_KEY) {
  try {
    if (typeof Notification === "undefined") return null;
    if (Notification.permission === "denied") return null;
    let permission = Notification.permission;
    if (permission === "default") {
      permission = await Notification.requestPermission();
    }
    if (permission !== "granted") return null;

    const messaging = await getMessagingSafe();
    if (!messaging) return null;

    const registration = await getOrRegisterFcmServiceWorker();
    const token = await getToken(messaging, {
      vapidKey,
      serviceWorkerRegistration: registration
    });

    return token || null;
  } catch (err) {
    console.error("registerPushIfPossible error:", err);
    return null;
  }
}

export async function saveLayoutPushToken(uid, token) {
  if (!uid || !token) return;

  try {
    await saveUserFcmTokenShared(uid, token);
  } catch (err) {
    console.error("savePushToken error:", err);
  }
}
