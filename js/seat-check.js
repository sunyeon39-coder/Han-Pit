/**
 * QR 착석 확인 — 근무자가 테이블 QR(seat-check.html?t=대회&s=seatId)을 휴대폰 카메라로 찍으면 열리는 화면.
 * 로그인돼 있으면 바로 서버(functions/seat-check.js seatCheckIn)에 확인을 보낸다.
 * 로그인 안 돼 있으면 확인할 내용을 잠깐 저장하고 로그인으로 → 로그인이 끝나면 이 화면으로 돌아온다
 * (js/login/main.js redirectToHubImmediately 가 PENDING_SEAT_CHECK_KEY 를 본다).
 */
import { app, auth, USING_EMULATOR } from "./firebase.js";
import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";
import { EMULATOR_HOST } from "./dev/emulator-mode.js";
import { PENDING_SEAT_CHECK_KEY } from "./shared/pending-seat-check.js";

const EMULATOR_FUNCTIONS_PORT = 5001;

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

function fmtClock(ms) {
  const d = new Date(Number(ms) || Date.now());
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

async function callSeatCheckIn() {
  const { getFunctions, httpsCallable, connectFunctionsEmulator } = await import(
    "https://www.gstatic.com/firebasejs/11.10.0/firebase-functions.js"
  );
  const functions = getFunctions(app, "asia-northeast3");
  if (USING_EMULATOR && !functions.__hanpitEmu) {
    connectFunctionsEmulator(functions, EMULATOR_HOST, EMULATOR_FUNCTIONS_PORT);
    functions.__hanpitEmu = true;
  }
  const call = httpsCallable(functions, "seatCheckIn", { timeout: 20000 });
  const res = await call({ tournamentId: tid, seatId });
  return res?.data || {};
}

let running = false;
async function runCheck() {
  if (running) return;
  running = true;
  show({ icon: "…", title: "착석 확인 중", detail: "잠시만 기다려 주세요" });
  try {
    const r = await callSeatCheckIn();
    const seat = r.label ? `SEAT ${r.label}` : "이 테이블";
    if (r.ok) {
      show({ icon: "✓", tone: "ok", title: "착석 확인 완료", detail: `${seat} · ${r.name || ""} · ${fmtClock(r.at)}` });
    } else if (r.reason === "not_assigned") {
      show({ icon: "!", tone: "bad", title: "배정된 자리가 아닙니다", detail: `${seat}에 지금 배정되어 있지 않습니다. 자리를 다시 확인하거나 관리자에게 알려 주세요.`, retry: true });
    } else if (r.reason === "seat_not_found") {
      show({ icon: "?", tone: "bad", title: "테이블을 찾을 수 없습니다", detail: "QR 이 오래됐을 수 있습니다. 관리자에게 알려 주세요." });
    } else {
      show({ icon: "?", tone: "bad", title: "QR 주소가 올바르지 않습니다", detail: "관리자에게 알려 주세요." });
    }
  } catch (err) {
    console.warn("[seat-check]", err?.code || err);
    show({ icon: "!", tone: "bad", title: "확인하지 못했습니다", detail: "인터넷 연결을 확인한 뒤 다시 시도해 주세요.", retry: true });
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
      show({ icon: "→", title: "로그인이 필요합니다", detail: "로그인하면 자동으로 착석을 확인합니다." });
      setTimeout(() => location.replace("./login.html"), 600);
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
