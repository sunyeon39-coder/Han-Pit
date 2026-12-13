/**
 * TOPIC 공지 마지막 값 캐시 — 대회 문서가 서버에서 오기 전에 바로 띄워,
 * 공지 띠가 늦게 혼자 나타나며 화면이 아래로 밀리는 것을 막는다.
 */
const KEY_PREFIX = "hanpit_topic_v1_";

export function readTopicCache(tournamentId = "") {
  const id = String(tournamentId || "").trim();
  if (!id) return null;
  try {
    const o = JSON.parse(localStorage.getItem(KEY_PREFIX + id) || "null");
    if (!o || typeof o !== "object") return null;
    return {
      topicText: String(o.topicText || ""),
      topicI18n: o.topicI18n && typeof o.topicI18n === "object" ? o.topicI18n : null
    };
  } catch {
    return null;
  }
}

export function writeTopicCache(tournamentId = "", topicText = "", topicI18n = null) {
  const id = String(tournamentId || "").trim();
  if (!id) return;
  try {
    localStorage.setItem(
      KEY_PREFIX + id,
      JSON.stringify({ topicText: String(topicText || ""), topicI18n: topicI18n || null })
    );
  } catch {
    /* ignore */
  }
}
