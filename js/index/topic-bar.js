import { IX } from "./state.js";
import { topicTextForLang } from "../shared/topic-i18n.js";
import { readTopicCache } from "../shared/topic-cache.js";
import { getTournamentId } from "./core-utils.js";

/** 대회 문서 도착 전 — 마지막으로 본 TOPIC 을 바로 띄운다 */
export function seedIndexTopicBarFromCache() {
  if (IX.currentTournament && "topicText" in IX.currentTournament) return;
  const cached = readTopicCache(getTournamentId());
  if (!cached) return;
  IX.currentTournament = { ...(IX.currentTournament || {}), ...cached };
  renderIndexTopicBar();
}

// 텍스트가 실제로 안 바뀌었으면 DOM을 다시 안 건드린다 — 이 함수를 부르는 쪽(tournament
// 문서 onSnapshot)은 공지 문구와 무관한 다른 필드가 바뀔 때도 매번 다시 호출하는데,
// textContent/animationDuration을 매번 같은 값으로 재대입해도 Safari에서는 흐르고 있던
// marquee 애니메이션이 처음부터 다시 시작돼(끊기고 다시 움직이는 것처럼 보임) 버린다.
let lastRenderedTopicText = null;

export function renderIndexTopicBar() {
  const text = topicTextForLang(IX.currentTournament?.topicText, IX.currentTournament?.topicI18n);
  if (IX.topicBar) IX.topicBar.hidden = !text;
  // 첫 화면 전 HTML 인라인 스크립트가 이미 같은 글을 띄웠으면 그대로 둔다 (마키 처음부터 다시 흐르는 것 방지)
  if (lastRenderedTopicText === null && IX.topicBarText && IX.topicBarText.textContent === text) lastRenderedTopicText = text;
  if (text === lastRenderedTopicText) return;
  lastRenderedTopicText = text;
  if (IX.topicBarText) {
    IX.topicBarText.textContent = text;
    const seconds = Math.min(60, Math.max(14, text.length * 0.32));
    IX.topicBarText.style.animationDuration = `${seconds}s`;
  }
}
