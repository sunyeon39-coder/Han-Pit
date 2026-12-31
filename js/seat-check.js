/**
 * QR 착석 확인 — 근무자가 테이블 QR(seat-check.html?t=대회&s=seatId)을 휴대폰 카메라로 찍으면 열리는 화면.
 * 로그인돼 있으면 바로 서버(functions/seat-check.js seatCheckIn)에 확인을 보낸다.
 * 로그인 안 돼 있으면 확인할 내용을 잠깐 저장하고 로그인으로 → 로그인이 끝나면 이 화면으로 돌아온다
 * (js/login/main.js redirectToHubImmediately 가 PENDING_SEAT_CHECK_KEY 를 본다).
 */
import { auth } from "./firebase.js";
import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";
import { PENDING_SEAT_CHECK_KEY } from "./shared/pending-seat-check.js";
import { callSeatCheckIn, describeSeatCheckResult, SEAT_CHECK_NETWORK_ERROR } from "./shared/seat-check-call.js";

const params = new URLSearchParams(location.search);
const tid = String(params.get("t") || "").trim();
const seatId = String(params.get("s") || "").trim();

const $ = (id) => document.getElementById(id);

function show({ icon = "", tone = "", title = "", detail = "", retry = false }) {
  const root = $("seatCheckRoot");
  if (root) root.dataset.tone = tone;
  $("seatCheckIcon").textContent = icon;
  $("seatCheckTitle").textContent = title;
  $("seatCheckDetail").textContent = detail;
  $("seatCheckRetry").hidden = !retry;
}

function appLink() {
  const a = $("seatCheckApp");
  if (!a) return;
  a.href = tid ? `./index.html?tournamentId=${encodeURIComponent(tid)}` : "./hub.html";
}

let running = false;
async function runCheck() {
  if (running) return;
  running = true;
  show({ icon: "…", title: "착석 확인 중", detail: "잠시만 기다려 주세요" });
  try {
    const r = await callSeatCheckIn(tid, seatId);
    show(describeSeatCheckResult(r));
    if (r.ok) navigator.vibrate?.(120);
  } catch (err) {
    console.warn("[seat-check]", err?.code || err);
    show(SEAT_CHECK_NETWORK_ERROR);
  } finally {
    running = false;
  }
}

function boot() {
  appLink();
  $("seatCheckRetry")?.addEventListener("click", () => void runCheck());
  if (!tid || !seatId) {
    show({ icon: "?", tone: "bad", title: "QR 주소가 올바르지 않습니다", detail: "관리자에게 알려 주세요." });
    return;
  }
  let handled = false;
  onAuthStateChanged(auth, (user) => {
    if (handled) return;
    handled = true;
    if (!user) {
      try {
        localStorage.setItem(PENDING_SEAT_CHECK_KEY, JSON.stringify({ t: tid, s: seatId, at: Date.now() }));
      } catch {
        /* 저장 못 하면 로그인 후 다시 찍으면 된다 */
      }
      // iPhone 은 카메라로 찍으면 Safari 가 열려, 홈 화면 앱(PWA)에 로그인돼 있어도 여기선 로그인이 따로다
      const ios = /iPhone|iPad|iPod/i.test(navigator.userAgent || "");
      show({
        icon: "→",
        title: "로그인이 필요합니다",
        detail: ios
          ? "로그인하면 자동으로 착석을 확인합니다. 다음부터는 홈 화면의 한핏 앱에서「QR 찍기」를 누르면 로그인 없이 바로 됩니다."
          : "로그인하면 자동으로 착석을 확인합니다."
      });
      setTimeout(() => location.replace("./login.html"), ios ? 2500 : 600);
      return;
    }
    try {
      localStorage.removeItem(PENDING_SEAT_CHECK_KEY);
    } catch {
      /* ignore */
    }
    void runCheck();
  });
}

boot();
