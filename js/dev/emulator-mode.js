/**
 * 로컬 테스트 환경(Firebase 에뮬레이터) 사용 여부.
 *
 * 이 Mac 에서(localhost) 주소에 ?emu=1 을 붙여 열었을 때만 켜진다. 같은 탭에서는 페이지를
 * 옮겨도 유지된다(sessionStorage). 실제 사이트(web.app)에서는 절대 켜지지 않는다.
 * 사용법: npm run emu  →  http://localhost:5050/login.html?emu=1
 */
const KEY = "hanpit_emulator_mode";

export const EMULATOR_HOST = "127.0.0.1";
export const EMULATOR_AUTH_PORT = 9099;
export const EMULATOR_FIRESTORE_PORT = 8080;

function isLocalHost() {
  if (typeof location === "undefined") return false;
  const h = String(location.hostname || "").toLowerCase();
  return h === "localhost" || h === "127.0.0.1";
}

export function isEmulatorMode() {
  if (!isLocalHost()) return false;
  try {
    const params = new URLSearchParams(location.search);
    if (params.get("emu") === "1") sessionStorage.setItem(KEY, "1");
    if (params.get("emu") === "0") sessionStorage.removeItem(KEY);
    return sessionStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
}
