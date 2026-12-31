/**
 * 근무자 "알림이 꺼져 있어요" 안내 — 근무자 화면(index 내 근무 상태 칸 · 휴대폰 TV)에 크게 보여 준다.
 * 2026-12-31 운영 데이터: 근무자 계정 약 36% 가 알림 토큰이 없었다 (상단 작은 「알림 켜기」 버튼만 있었음).
 *
 * 상태
 *   ok          — 알림 허용됨 (안내 없음)
 *   enable      — 아직 안 물어봄 → 「알림 켜기」 버튼
 *   denied      — 차단됨 → 기기 설정에서 허용 안내
 *   ios_install — iPhone Safari 탭 → 홈 화면에 추가해야 알림 가능
 *   unsupported — 이 브라우저에선 불가 (안내 없음 — 할 수 있는 게 없다)
 */
import { alertFcmRegistrationResult, isWebPushUiOfferable, registerFcmWebPushAndSave } from "./fcm-web-push.js";

const SNOOZE_KEY = "hanpit_push_nudge_snooze_v1";
const SNOOZE_MS = 8 * 60 * 60 * 1000;

function isIos() {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  return /iPad|iPhone|iPod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

function isStandalone() {
  try {
    return navigator.standalone === true || window.matchMedia?.("(display-mode: standalone)")?.matches === true;
  } catch (_) {
    return false;
  }
}

export function pushNudgeState() {
  if (typeof window === "undefined" || !isWebPushUiOfferable()) return "unsupported";
  if (!("Notification" in window)) return isIos() && !isStandalone() ? "ios_install" : "unsupported";
  const p = Notification.permission;
  if (p === "granted") return "ok";
  if (p === "denied") return "denied";
  return "enable";
}

function snoozed() {
  try {
    return Number(localStorage.getItem(SNOOZE_KEY) || 0) > Date.now();
  } catch (_) {
    return false;
  }
}

/** 지금 보여 줄 안내 상태 ("" = 안 보임) */
export function visiblePushNudgeState() {
  const s = pushNudgeState();
  if (s === "ok" || s === "unsupported") return "";
  // 차단·홈 화면 안내는 "나중에" 를 누르면 잠시 숨긴다. 「알림 켜기」는 한 번 누르면 끝나므로 계속 보여 준다
  if (s !== "enable" && snoozed()) return "";
  return s;
}

const TEXT = {
  enable: {
    title: "알림이 꺼져 있어요",
    body: "켜 두면 자리 배치·교대·호출을 화면을 안 봐도 바로 받아요.",
    action: `<button type="button" class="hp-push-nudge__btn" data-push-nudge-enable>알림 켜기</button>`
  },
  denied: {
    title: "알림이 차단돼 있어요",
    body: "자리 배치·호출 알림을 못 받아요. 휴대폰 설정 → 브라우저(또는 Han Pit 앱) → 알림에서 허용해 주세요.",
    action: `<button type="button" class="hp-push-nudge__later" data-push-nudge-later>나중에</button>`
  },
  ios_install: {
    title: "iPhone 은 홈 화면 앱에서만 알림이 와요",
    body: "Safari 아래 공유(□↑) → 「홈 화면에 추가」 → 홈 화면의 Han Pit 아이콘으로 열고 「알림 켜기」를 눌러 주세요.",
    action: `<button type="button" class="hp-push-nudge__later" data-push-nudge-later>나중에</button>`
  }
};

export function pushNudgeHtml(state) {
  const t = TEXT[state];
  if (!t) return "";
  return `
    <div class="hp-push-nudge is-${state}" role="status" data-push-nudge="${state}">
      <div class="hp-push-nudge__text">
        <strong class="hp-push-nudge__title">${t.title}</strong>
        <span class="hp-push-nudge__body">${t.body}</span>
      </div>
      ${t.action}
    </div>`;
}

/**
 * 안내 안 버튼 클릭 처리 — 처리했으면 true. 끝나면 rerender() 로 다시 그린다.
 * (iOS 는 알림 권한 요청이 탭 바로 안에서 일어나야 해서 await 전에 registerFcmWebPushAndSave 를 부른다)
 */
export function handlePushNudgeClick(target, uid, rerender = () => {}) {
  const el = target instanceof Element ? target : null;
  if (!el) return false;
  if (el.closest("[data-push-nudge-later]")) {
    try {
      localStorage.setItem(SNOOZE_KEY, String(Date.now() + SNOOZE_MS));
    } catch (_) {
      /* ignore */
    }
    rerender();
    return true;
  }
  const btn = el.closest("[data-push-nudge-enable]");
  if (!btn) return false;
  if (!uid) return true;
  btn.disabled = true;
  btn.textContent = "켜는 중…";
  void registerFcmWebPushAndSave(uid)
    .then((r) => {
      if (!r?.ok) alertFcmRegistrationResult(r);
    })
    .finally(() => {
      // 다른 화면의 상단 「알림 켜기」 버튼도 상태를 맞추게
      try {
        window.dispatchEvent(new CustomEvent("hanpit:push-permission-changed"));
      } catch (_) {
        /* ignore */
      }
      rerender();
    });
  return true;
}
