/** 패널 스크롤 위치 저장·복원 (다시 그릴 때 스크롤이 튀지 않게) — panel-ui.js 에서 분리 */
import { layoutIsMobile } from "../layout/layout-main-route-env.js";
import { GL } from "./state.js";
import { getPcSeatScrollEl, getPcWaitScrollEl } from "./pc-panel-split.js";

export function capturePanelScroll() {
  if (layoutIsMobile()) return;
  const waitScroll = getPcWaitScrollEl();
  const seatScroll = getPcSeatScrollEl();
  if (waitScroll) GL.waitListScrollTop = waitScroll.scrollTop;
  if (seatScroll) GL.seatListScrollTop = seatScroll.scrollTop;
}

export function restorePanelScroll() {
  if (layoutIsMobile()) return;
  const waitTop = Number(GL.waitListScrollTop) || 0;
  const seatTop = Number(GL.seatListScrollTop) || 0;
  const apply = () => {
    const waitScroll = getPcWaitScrollEl();
    const seatScroll = getPcSeatScrollEl();
    if (waitScroll) waitScroll.scrollTop = waitTop;
    if (seatScroll) seatScroll.scrollTop = seatTop;
  };
  apply();
  requestAnimationFrame(apply);
}
