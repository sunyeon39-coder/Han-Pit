import { db } from "../firebase.js";
import { doc, setDoc } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { GL } from "./state.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import { topicTextForLang } from "../shared/topic-i18n.js";
import { readTopicCache, writeTopicCache } from "../shared/topic-cache.js";

/** 대회 문서 도착 전 — 마지막으로 본 TOPIC 을 바로 띄운다 */
export function seedGlobalLayoutTopicBarFromCache() {
  if (GL.topicText) return;
  const cached = readTopicCache(GL.tournamentId);
  if (!cached?.topicText) return;
  GL.topicText = cached.topicText;
  GL.topicI18n = cached.topicI18n;
  renderGlobalLayoutTopicBar();
}

export function initGlobalLayoutTopicBarDom() {
  GL.topicEditBtn?.addEventListener("click", () => void editGlobalLayoutTopic());
}

// 텍스트가 실제로 안 바뀌었으면 DOM을 다시 안 건드린다 — textContent/animationDuration을
// 매번 같은 값으로 재대입해도 Safari에서는 흐르고 있던 marquee 애니메이션이 처음부터
// 다시 시작돼(끊기고 다시 움직이는 것처럼 보임) 버린다.
let lastRenderedTopicText = null;

export function renderGlobalLayoutTopicBar() {
  // 고른 언어로 번역된 글(없으면 원문) — 관리자가 고칠 때는 원문(GL.topicText)을 고친다
  const text = topicTextForLang(GL.topicText, GL.topicI18n);
  document.body.classList.toggle("has-topic-bar", !!text);
  if (GL.topicBar) GL.topicBar.hidden = !text;
  // 첫 화면 전 HTML 인라인 스크립트가 이미 같은 글을 띄웠으면 그대로 둔다 (마키 처음부터 다시 흐르는 것 방지)
  if (lastRenderedTopicText === null && GL.topicBarText && GL.topicBarText.textContent === text) lastRenderedTopicText = text;
  if (text === lastRenderedTopicText) return;
  lastRenderedTopicText = text;
  if (GL.topicBarText) {
    GL.topicBarText.textContent = text;
    const seconds = Math.min(80, Math.max(14, text.length * 0.32));
    GL.topicBarText.style.animationDuration = `${seconds}s`;
  }
}

async function editGlobalLayoutTopic() {
  if (!canManageGlobalLayoutOps() || !GL.tournamentId) return;
  const next = prompt("공지 문구를 입력하세요 (비워두면 배너가 사라집니다)", GL.topicText || "");
  if (next === null) return;
  const trimmed = next.trim();
  if (trimmed === String(GL.topicText || "").trim()) return;
  try {
    await setDoc(doc(db, "tournaments", GL.tournamentId), { topicText: trimmed }, { merge: true });
    GL.topicText = trimmed;
    renderGlobalLayoutTopicBar();
  } catch (err) {
    console.error("topic bar update error:", err);
    alert("공지 문구 저장에 실패했습니다.");
  }
}
