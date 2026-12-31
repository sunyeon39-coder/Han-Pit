/**
 * QR 착석 확인 — 서버 호출(functions/seat-check.js seatCheckIn)과 QR 주소 해석.
 * 테이블 QR 을 휴대폰 카메라로 찍어 열린 화면(js/seat-check.js)과 앱 안 스캐너(js/shared/seat-qr-scanner.js)가 같이 쓴다.
 */
import { app, USING_EMULATOR } from "../firebase.js";
import { EMULATOR_HOST } from "../dev/emulator-mode.js";

const EMULATOR_FUNCTIONS_PORT = 5001;

/** @returns {Promise<{ok:boolean, reason?:string, label?:string, name?:string, kind?:string, at?:number}>} */
export async function callSeatCheckIn(tournamentId, seatId) {
  const { getFunctions, httpsCallable, connectFunctionsEmulator } = await import(
    "https://www.gstatic.com/firebasejs/11.10.0/firebase-functions.js"
  );
  const functions = getFunctions(app, "asia-northeast3");
  if (USING_EMULATOR && !functions.__hanpitEmu) {
    connectFunctionsEmulator(functions, EMULATOR_HOST, EMULATOR_FUNCTIONS_PORT);
    functions.__hanpitEmu = true;
  }
  const call = httpsCallable(functions, "seatCheckIn", { timeout: 20000 });
  const res = await call({ tournamentId: String(tournamentId || "").trim(), seatId: String(seatId || "").trim() });
  return res?.data || {};
}

/**
 * 찍은 QR 글자 → { t, s } — 한핏 테이블 QR(…/seat-check.html?t=&s=)이 아니면 null.
 * 다른 사이트 주소는 받지 않는다(같은 출처만).
 */
export function parseSeatCheckQr(text, origin = typeof location !== "undefined" ? location.origin : "") {
  try {
    const u = new URL(String(text || "").trim());
    if (origin && u.origin !== origin) return null;
    if (!/\/seat-check\.html$/i.test(u.pathname)) return null;
    const t = String(u.searchParams.get("t") || "").trim();
    const s = String(u.searchParams.get("s") || "").trim();
    return t && s ? { t, s } : null;
  } catch {
    return null;
  }
}

function fmtClock(ms) {
  const d = new Date(Number(ms) || Date.now());
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** 서버 결과 → 화면 문구 { tone: "ok"|"bad", icon, title, detail, retry } */
export function describeSeatCheckResult(r = {}) {
  const seat = r.label ? `SEAT ${r.label}` : "이 테이블";
  if (r.ok) return { tone: "ok", icon: "✓", title: "착석 확인 완료", detail: `${seat} · ${r.name || ""} · ${fmtClock(r.at)}`, retry: false };
  if (r.reason === "not_assigned") {
    return { tone: "bad", icon: "!", title: "배정된 자리가 아닙니다", detail: `${seat}에 지금 배정되어 있지 않습니다. 자리를 다시 확인하거나 관리자에게 알려 주세요.`, retry: true };
  }
  if (r.reason === "seat_not_found") return { tone: "bad", icon: "?", title: "테이블을 찾을 수 없습니다", detail: "QR 이 오래됐을 수 있습니다. 관리자에게 알려 주세요.", retry: false };
  if (r.reason === "unauthenticated") return { tone: "bad", icon: "!", title: "로그인이 필요합니다", detail: "한핏에 로그인한 뒤 다시 찍어 주세요.", retry: false };
  return { tone: "bad", icon: "?", title: "QR 주소가 올바르지 않습니다", detail: "관리자에게 알려 주세요.", retry: false };
}

export const SEAT_CHECK_NETWORK_ERROR = {
  tone: "bad",
  icon: "!",
  title: "확인하지 못했습니다",
  detail: "인터넷 연결을 확인한 뒤 다시 시도해 주세요.",
  retry: true
};
