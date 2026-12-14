/** index → 통합 배치도 이동 버튼 (누르기 전에 미리 불러오기) — main.js 에서 분리 */
import { getTournamentId } from "./core-utils.js";
import { IX } from "./state.js";
import { prefetchPageOnce } from "../shared/page-prefetch.js";
import { buildGlobalLayoutHref, resolveGlobalLayoutEventContext } from "./index-page-helpers.js";

/** 통합 배치도 이동 버튼 (미리 불러오기·이동) — wireIndexPageControls 에서 분리 */
export function bindIndexGlobalLayoutNav() {
  const prefetchGlobalLayout = () => {
    const href = buildGlobalLayoutHref();
    if (href) prefetchPageOnce(href);
  };
  const goToGlobalLayout = () => {
    const tournamentId = getTournamentId();
    if (!tournamentId) {
      alert("대회 정보가 없습니다.");
      return;
    }
    sessionStorage.setItem("tournamentId", tournamentId);
    const { eventId, boxId } = resolveGlobalLayoutEventContext();
    if (eventId && boxId) {
      sessionStorage.setItem("eventId", eventId);
      sessionStorage.setItem("boxId", boxId);
    }
    const href = buildGlobalLayoutHref();
    if (href) location.href = href;
  };

  IX.topicGlobalLayoutBtn?.addEventListener("pointerenter", prefetchGlobalLayout, { passive: true });
  IX.topicGlobalLayoutBtn?.addEventListener("focus", prefetchGlobalLayout, { passive: true });
  IX.topicGlobalLayoutBtn?.addEventListener("click", goToGlobalLayout);
}
