/**
 * 이 브라우저 창(탭) 하나를 구분하는 ID — 같은 계정으로 창을 여러 개 열었을 때
 * "이 창"과 "내 다른 창"을 나누는 데 쓴다 (임시 배치 공유, 대기 선택 표시).
 * sessionStorage 라 새로고침해도 유지되고, 창마다 다르다.
 */
export const GL_SESSION_ID = (() => {
  try {
    const KEY = "hanpit_gl_staged_session_v1";
    const existing = sessionStorage.getItem(KEY);
    if (existing) return existing;
    const next = Math.random().toString(36).slice(2, 10);
    sessionStorage.setItem(KEY, next);
    return next;
  } catch {
    return Math.random().toString(36).slice(2, 10);
  }
})();
