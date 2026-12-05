/**
 * Firestore SDK 치명 오류 자동 복구.
 *
 * "FIRESTORE (10.14.1) INTERNAL ASSERTION FAILED: Unexpected state" 가 한 번 나면 그 페이지의
 * Firestore 인스턴스(AsyncQueue)는 영구히 고장 나, 이후 모든 읽기·쓰기(강제 퇴근, 배치 등)가 같은
 * 오류로 실패한다. 주로 여러 탭이 IndexedDB 캐시를 함께 쓰는(multi-tab) 상태에서 생긴다.
 * 고칠 방법은 새 인스턴스뿐이라:
 *   1회차: 안내 후 새로고침
 *   2분 안에 또: Firestore 캐시(IndexedDB)를 지우고, 이 기기는 6시간 동안 메모리 캐시로 동작
 *               (firebase.js 가 shouldUseMemoryFirestoreCache() 로 확인) 후 새로고침
 */
import { clearFirestoreCacheAndReload } from "./firestore-stall-recovery.js";

const RELOAD_LOG_KEY = "hanpit_fs_fatal_reloads_v1";
const MEMCACHE_UNTIL_KEY = "hanpit_fs_memcache_until_v1";
const REPEAT_WINDOW_MS = 2 * 60 * 1000;
const MEMCACHE_MS = 6 * 60 * 60 * 1000;

let recovering = false;

export function isFatalFirestoreError(value) {
  const text = typeof value === "string" ? value : String(value?.message || value || "");
  return /FIRESTORE \([\d.]+\) INTERNAL ASSERTION FAILED/i.test(text) || /AsyncQueue is already failed/i.test(text);
}

export function shouldUseMemoryFirestoreCache() {
  try {
    return Number(localStorage.getItem(MEMCACHE_UNTIL_KEY) || 0) > Date.now();
  } catch {
    return false;
  }
}

function readRecentReloads(now) {
  try {
    const list = JSON.parse(sessionStorage.getItem(RELOAD_LOG_KEY) || "[]");
    return Array.isArray(list) ? list.filter((t) => now - Number(t) < REPEAT_WINDOW_MS) : [];
  } catch {
    return [];
  }
}

function showNotice(text) {
  try {
    const el = document.createElement("div");
    el.setAttribute("role", "alert");
    el.textContent = text;
    el.style.cssText =
      "position:fixed;left:50%;top:20px;transform:translateX(-50%);z-index:2147483647;" +
      "background:#7a3b12;color:#fff;border:1px solid #b0581c;border-radius:10px;" +
      "padding:12px 18px;font-size:15px;font-weight:700;box-shadow:0 6px 24px rgba(0,0,0,.45);max-width:92vw;";
    (document.body || document.documentElement).appendChild(el);
  } catch {
    /* noop */
  }
}

export function recoverFromFatalFirestoreError(reason = "") {
  if (recovering) return;
  recovering = true;
  const now = Date.now();
  const recent = readRecentReloads(now);
  try {
    sessionStorage.setItem(RELOAD_LOG_KEY, JSON.stringify([...recent, now]));
  } catch {
    /* noop */
  }
  console.warn("[firestore-fatal-recovery] Firestore 내부 오류 — 새로고침으로 복구:", String(reason).slice(0, 200));

  if (recent.length >= 1) {
    // 새로고침했는데도 금방 또 고장 — IndexedDB 캐시 문제로 보고 캐시를 비우고 메모리 캐시로 전환
    try {
      localStorage.setItem(MEMCACHE_UNTIL_KEY, String(now + MEMCACHE_MS));
    } catch {
      /* noop */
    }
    showNotice("연결 오류가 반복되어 저장된 캐시를 정리하고 새로고침합니다…");
    setTimeout(() => void clearFirestoreCacheAndReload(), 900);
    return;
  }
  showNotice("연결 오류가 발생해 새로고침합니다…");
  setTimeout(() => location.reload(), 900);
}

/** firebase.js 에서 한 번 호출 — SDK 로그와 처리 안 된 Promise 오류에서 치명 오류를 감지 */
export function installFirestoreFatalRecovery(onLog) {
  try {
    if (typeof onLog === "function") {
      onLog(
        (entry) => {
          const msg = [entry?.message, ...(Array.isArray(entry?.args) ? entry.args : [])].join(" ");
          if (isFatalFirestoreError(msg)) recoverFromFatalFirestoreError(msg);
        },
        { level: "error" }
      );
    }
  } catch (err) {
    console.warn("installFirestoreFatalRecovery onLog:", err);
  }
  try {
    window.addEventListener("unhandledrejection", (ev) => {
      if (isFatalFirestoreError(ev?.reason)) recoverFromFatalFirestoreError(ev.reason?.message || ev.reason);
    });
    window.addEventListener("error", (ev) => {
      if (isFatalFirestoreError(ev?.error || ev?.message)) recoverFromFatalFirestoreError(ev?.message);
    });
  } catch {
    /* noop */
  }
}
