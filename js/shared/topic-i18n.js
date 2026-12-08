/**
 * TOPIC 공지 — 고른 언어(i18n.js 의 window.HANPIT_LANG)로 보여줄 글.
 * 관리자가 어느 언어로 쓰든 서버(functions translateTournamentTopic)가
 * tournaments/{id}.topicI18n = { src, ko, en, ja } 를 채운다. src 가 지금 글과 다르면(번역 전) 원문.
 */
export function topicTextForLang(topicText = "", topicI18n = null) {
  const src = String(topicText || "").trim();
  if (!src) return "";
  const lang = typeof window !== "undefined" ? window.HANPIT_LANG || "ko" : "ko";
  const t = topicI18n && typeof topicI18n === "object" ? topicI18n : null;
  if (!t || String(t.src || "").trim() !== src) return src;
  return String(t[lang] || "").trim() || src;
}
