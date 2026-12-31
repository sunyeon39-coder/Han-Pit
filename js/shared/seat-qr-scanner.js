/**
 * 앱 안 QR 스캐너 — 근무자가 한핏(홈 화면 앱 포함) 안에서 테이블 QR 을 찍어 착석을 확인한다.
 *
 * 왜 앱 안에서: iPhone 은 기본 카메라로 QR 을 찍으면 항상 Safari 가 열리고, 홈 화면 앱(PWA)과
 * Safari 는 로그인이 따로라 PWA 만 쓰는 근무자는 찍을 때마다 Safari 에서 다시 로그인해야 했다.
 * 앱 안에서 찍으면 이미 로그인된 계정으로 바로 서버에 확인을 보낸다.
 *
 * 인식: BarcodeDetector(안드로이드 크롬 등) → 없으면 jsQR(CDN, 처음 열 때만 받음).
 * 찍은 주소는 같은 사이트의 seat-check.html?t=&s= 만 받는다 (js/shared/seat-check-call.js).
 */
import { callSeatCheckIn, describeSeatCheckResult, parseSeatCheckQr, SEAT_CHECK_NETWORK_ERROR } from "./seat-check-call.js";

const JSQR_URL = "https://cdn.jsdelivr.net/npm/jsqr@1.4.0/+esm";
const SCAN_INTERVAL_MS = 160;
const STYLE_ID = "hanpit-seat-qr-scanner-style";

let jsqrPromise = null;
let current = null;

function loadJsQr() {
  if (!jsqrPromise) {
    jsqrPromise = import(JSQR_URL)
      .then((m) => m.default || m.jsQR)
      .catch((err) => {
        jsqrPromise = null;
        throw err;
      });
  }
  return jsqrPromise;
}

async function makeDetector() {
  try {
    if (typeof window.BarcodeDetector === "function") {
      const formats = (await window.BarcodeDetector.getSupportedFormats?.()) || [];
      if (formats.includes("qr_code")) {
        const det = new window.BarcodeDetector({ formats: ["qr_code"] });
        return async (video) => {
          const codes = await det.detect(video);
          return codes?.[0]?.rawValue || "";
        };
      }
    }
  } catch {
    /* jsQR 로 */
  }
  const jsQR = await loadJsQr();
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  let n = 0;
  // 번갈아: 가운데 네모(빠름) / 화면 전체(네모 밖에 걸친 QR) — 4번에 1번은 반전(어두운 화면에 띄운 QR)도
  return async (video) => {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) return "";
    n += 1;
    const full = n % 2 === 0;
    const sw = full ? vw : Math.min(vw, vh);
    const sh = full ? vh : Math.min(vw, vh);
    const scale = Math.min(1, (full ? 960 : 720) / Math.max(sw, sh));
    const w = Math.round(sw * scale);
    const h = Math.round(sh * scale);
    canvas.width = w;
    canvas.height = h;
    ctx.drawImage(video, (vw - sw) / 2, (vh - sh) / 2, sw, sh, 0, 0, w, h);
    const img = ctx.getImageData(0, 0, w, h);
    const code = jsQR(img.data, w, h, { inversionAttempts: n % 4 === 3 ? "attemptBoth" : "dontInvert" });
    return code?.data || "";
  };
}

function injectStyle() {
  if (document.getElementById(STYLE_ID)) return;
  const st = document.createElement("style");
  st.id = STYLE_ID;
  st.textContent = `
.hp-qrscan{position:fixed;inset:0;z-index:2147483000;background:#000;color:#eef2ff;display:flex;flex-direction:column;
  font-family:"Pretendard",-apple-system,BlinkMacSystemFont,"Apple SD Gothic Neo",sans-serif;
  padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)}
.hp-qrscan__top{display:flex;align-items:center;justify-content:space-between;padding:12px 16px;gap:12px}
.hp-qrscan__title{font-size:17px;font-weight:800}
.hp-qrscan__x{min-width:44px;min-height:44px;border:1px solid rgba(255,255,255,.3);border-radius:12px;background:transparent;color:#fff;font-size:18px}
.hp-qrscan__stage{position:relative;flex:1;overflow:hidden;display:flex;align-items:center;justify-content:center}
.hp-qrscan__video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
.hp-qrscan__frame{position:relative;width:min(70vw,70vh,300px);aspect-ratio:1;border-radius:18px;box-shadow:0 0 0 9999px rgba(0,0,0,.5);border:3px solid rgba(255,255,255,.9)}
.hp-qrscan__msg.is-bad{color:#fbbf24;font-weight:800}
.hp-qrscan__msg{padding:14px 16px 22px;text-align:center;font-size:15px;line-height:1.5;color:rgba(238,242,255,.8);min-height:60px}
.hp-qrscan__result{position:absolute;inset:0;background:#060c17;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;padding:24px 16px;text-align:center}
.hp-qrscan__result[hidden]{display:none}
.hp-qrscan__icon{width:112px;height:112px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:58px;font-weight:900;border:3px solid rgba(238,242,255,.25);color:rgba(238,242,255,.7)}
.hp-qrscan__result[data-tone="ok"] .hp-qrscan__icon{background:#22c55e;border-color:#22c55e;color:#fff}
.hp-qrscan__result[data-tone="bad"] .hp-qrscan__icon{border-color:#ef4444;color:#ef4444}
.hp-qrscan__rtitle{margin:4px 0 0;font-size:24px;font-weight:900}
.hp-qrscan__result[data-tone="ok"] .hp-qrscan__rtitle{color:#4ade80}
.hp-qrscan__result[data-tone="bad"] .hp-qrscan__rtitle{color:#f87171}
.hp-qrscan__rdetail{margin:0;max-width:340px;font-size:15px;line-height:1.5;color:rgba(238,242,255,.7);word-break:keep-all}
.hp-qrscan__actions{display:flex;gap:10px;flex-wrap:wrap;justify-content:center;margin-top:12px}
.hp-qrscan__btn{min-height:48px;padding:0 22px;border-radius:12px;border:1px solid #eef2ff;background:#eef2ff;color:#060c17;font:inherit;font-size:16px;font-weight:700}
.hp-qrscan__btn--ghost{background:transparent;color:#eef2ff;border-color:rgba(238,242,255,.35)}
.hp-qrscan__btn[hidden]{display:none}`;
  document.head.appendChild(st);
}

function cameraErrorText(err) {
  const name = String(err?.name || "");
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "카메라 권한이 꺼져 있습니다. 휴대폰 설정에서 이 앱(또는 브라우저)의 카메라를 허용해 주세요. 휴대폰 카메라 앱으로 QR 을 찍어도 됩니다.";
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") return "카메라를 찾을 수 없습니다. 휴대폰 카메라 앱으로 QR 을 찍어 주세요.";
  if (name === "NotReadableError") return "다른 앱이 카메라를 쓰고 있습니다. 다른 앱을 닫고 다시 시도해 주세요.";
  return "카메라를 열지 못했습니다. 휴대폰 카메라 앱으로 QR 을 찍어 주세요.";
}

/** 스캐너 열기 — 이미 열려 있으면 그대로 */
export function openSeatQrScanner() {
  if (current) return;
  injectStyle();
  const el = document.createElement("div");
  el.className = "hp-qrscan";
  el.setAttribute("role", "dialog");
  el.setAttribute("aria-modal", "true");
  el.setAttribute("aria-label", "QR 착석 확인");
  el.innerHTML = `
    <div class="hp-qrscan__top">
      <div class="hp-qrscan__title">테이블 QR 찍기</div>
      <button type="button" class="hp-qrscan__x" data-qrs-close aria-label="닫기">✕</button>
    </div>
    <div class="hp-qrscan__stage">
      <video class="hp-qrscan__video" playsinline muted autoplay></video>
      <div class="hp-qrscan__frame" aria-hidden="true"></div>
      <div class="hp-qrscan__result" hidden>
        <div class="hp-qrscan__icon" aria-hidden="true"></div>
        <h2 class="hp-qrscan__rtitle"></h2>
        <p class="hp-qrscan__rdetail"></p>
        <div class="hp-qrscan__actions">
          <button type="button" class="hp-qrscan__btn" data-qrs-again hidden>다시 찍기</button>
          <button type="button" class="hp-qrscan__btn hp-qrscan__btn--ghost" data-qrs-close>닫기</button>
        </div>
      </div>
    </div>
    <div class="hp-qrscan__msg">앉은 테이블의 QR 을 네모 안에 맞춰 주세요</div>`;
  document.body.appendChild(el);

  const state = { el, stream: null, timer: 0, busy: false, closed: false, lastBad: "" };
  current = state;
  const video = el.querySelector("video");
  const msg = el.querySelector(".hp-qrscan__msg");
  const result = el.querySelector(".hp-qrscan__result");

  const stopCamera = () => {
    if (state.timer) clearTimeout(state.timer);
    state.timer = 0;
    state.stream?.getTracks?.().forEach((t) => {
      try {
        t.stop();
      } catch {
        /* ignore */
      }
    });
    state.stream = null;
    try {
      video.srcObject = null;
    } catch {
      /* ignore */
    }
  };

  const close = () => {
    if (state.closed) return;
    state.closed = true;
    stopCamera();
    document.removeEventListener("visibilitychange", onVisibility);
    el.remove();
    if (current === state) current = null;
  };

  const showResult = (d) => {
    stopCamera();
    result.hidden = false;
    result.dataset.tone = d.tone || "";
    result.querySelector(".hp-qrscan__icon").textContent = d.icon || "";
    result.querySelector(".hp-qrscan__rtitle").textContent = d.title || "";
    result.querySelector(".hp-qrscan__rdetail").textContent = d.detail || "";
    result.querySelector("[data-qrs-again]").hidden = !d.retry;
    msg.textContent = "";
  };

  const onCode = async (text) => {
    const parsed = parseSeatCheckQr(text);
    if (!parsed) {
      if (state.lastBad !== text) {
        state.lastBad = text;
        msg.textContent = "한핏 테이블 QR 이 아닙니다. 테이블에 놓인 QR 을 찍어 주세요.";
        msg.classList.add("is-bad");
        console.warn("[seat-qr-scanner] not a seat QR:", String(text).slice(0, 120));
      }
      return false;
    }
    state.busy = true;
    stopCamera();
    showResult({ icon: "…", tone: "", title: "착석 확인 중", detail: "잠시만 기다려 주세요" });
    try {
      const r = await callSeatCheckIn(parsed.t, parsed.s);
      if (state.closed) return true;
      showResult(describeSeatCheckResult(r));
      if (r.ok) navigator.vibrate?.(120);
    } catch (err) {
      console.warn("[seat-qr-scanner]", err?.code || err);
      if (!state.closed) showResult(SEAT_CHECK_NETWORK_ERROR);
    } finally {
      state.busy = false;
    }
    return true;
  };

  const start = async () => {
    result.hidden = true;
    state.lastBad = "";
    msg.classList.remove("is-bad");
    msg.textContent = "카메라를 여는 중…";
    if (!navigator.mediaDevices?.getUserMedia) {
      showResult({ tone: "bad", icon: "!", title: "카메라를 쓸 수 없습니다", detail: cameraErrorText(null), retry: false });
      return;
    }
    // 카메라와 인식기를 같이 준비하되, 실패 안내는 따로
    const camP = navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
    const detP = makeDetector();
    detP.catch(() => {});
    try {
      state.stream = await camP;
    } catch (err) {
      console.warn("[seat-qr-scanner] camera:", err?.name || err);
      if (!state.closed) showResult({ tone: "bad", icon: "!", title: "카메라를 쓸 수 없습니다", detail: cameraErrorText(err), retry: true });
      return;
    }
    let detect;
    try {
      detect = await detP;
    } catch (err) {
      console.warn("[seat-qr-scanner] decoder:", err);
      stopCamera();
      if (!state.closed) showResult({ tone: "bad", icon: "!", title: "스캐너를 열지 못했습니다", detail: "인터넷 연결을 확인한 뒤 다시 시도해 주세요.", retry: true });
      return;
    }
    if (state.closed) {
      stopCamera();
      return;
    }
    video.srcObject = state.stream;
    try {
      await video.play();
    } catch {
      /* autoplay 로 재생됨 */
    }
    msg.textContent = "앉은 테이블의 QR 을 네모 안에 맞춰 주세요";
    const tick = async () => {
      if (state.closed || !state.stream || state.busy) return;
      try {
        const text = video.readyState >= 2 ? await detect(video) : "";
        if (text && (await onCode(text))) return;
      } catch {
        /* 다음 프레임 */
      }
      if (!state.closed && state.stream) state.timer = setTimeout(tick, SCAN_INTERVAL_MS);
    };
    tick();
  };

  // 화면을 내렸다 올리면 카메라가 끊기므로 다시 연다 (결과 화면이면 그대로)
  const onVisibility = () => {
    if (state.closed) return;
    if (document.visibilityState === "hidden") stopCamera();
    else if (result.hidden && !state.stream && !state.busy) void start();
  };
  document.addEventListener("visibilitychange", onVisibility);

  el.addEventListener("click", (e) => {
    const t = e.target instanceof Element ? e.target : null;
    if (t?.closest("[data-qrs-close]")) close();
    else if (t?.closest("[data-qrs-again]")) void start();
  });

  void start();
}

export function closeSeatQrScanner() {
  current?.el?.querySelector("[data-qrs-close]")?.click();
}
