/**
 * 로컬 테스트 환경 전용 — ?emuLogin=<테스트 이메일> 로 열면 그 테스트 계정으로 바로 로그인.
 * (에뮬레이터 모드에서만 firebase.js 가 동적으로 불러오므로 실제 사이트 번들에는 실행되지 않는다)
 * 테스트 계정·비밀번호는 scripts/emulator/seed.mjs 가 만든다.
 */
import { signInWithEmailAndPassword } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js";

export const EMULATOR_TEST_PASSWORD = "hanpit-test-only";

export async function runEmulatorLoginFromUrl(auth) {
  const params = new URLSearchParams(location.search);
  const email = String(params.get("emuLogin") || "").trim();
  if (!email) return;
  params.delete("emuLogin");
  const q = params.toString();
  history.replaceState(null, "", location.pathname + (q ? `?${q}` : "") + location.hash);
  try {
    await signInWithEmailAndPassword(auth, email, EMULATOR_TEST_PASSWORD);
  } catch (err) {
    console.error("[emulator] 테스트 로그인 실패:", email, err);
  }
}
