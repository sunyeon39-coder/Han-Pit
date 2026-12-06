/**
 * 캔버스 바로 위 한 줄 — 체인 목록(chain-groups.js)과 게임별 보기(game-view.js)가 같이 쓴다.
 * 둘 다 없으면 비어서 보이지 않는다.
 */
export function ensureCanvasLegendBar(viewport) {
  const host = viewport?.parentElement;
  if (!host) return null;
  let bar = host.querySelector(":scope > .gl-canvas-legends");
  if (!bar) {
    bar = document.createElement("div");
    bar.className = "gl-canvas-legends";
  }
  if (bar.nextElementSibling !== viewport) host.insertBefore(bar, viewport);
  return bar;
}
