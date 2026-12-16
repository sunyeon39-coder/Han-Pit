/** TOPIC 공지 번역 (한국어 · English · 日本語) (index.js 에서 분리) */
const {onDocumentWritten} = require("firebase-functions/v2/firestore");
const {FieldValue} = require("firebase-admin/firestore");

function buildTopicTranslator({}) {
  /* ---------------- TOPIC 공지 번역 (한국어 · English · 日本語) ----------------
   * 관리자가 tournaments/{tid}.topicText 를 어느 언어로 쓰든 세 언어로 번역해
   * topicI18n = { src, ko, en, ja, from, at } 에 저장한다. 화면은 고른 언어로 보여준다(js/shared/topic-i18n.js).
   * Google Cloud Translation API(v2) — 프로젝트에서 translate.googleapis.com 을 켜야 한다.
   * 실패하면 topicI18n 을 안 바꾼다(화면은 원문 그대로).
   */
  const TOPIC_LANGS = ["ko", "en", "ja"];

  async function getMetadataAccessToken() {
    const res = await fetch(
      "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token",
      {headers: {"Metadata-Flavor": "Google"}}
    );
    if (!res.ok) throw new Error(`metadata token ${res.status}`);
    const data = await res.json();
    return data.access_token;
  }

  async function translateText(text, target, token) {
    const res = await fetch("https://translation.googleapis.com/language/translate/v2", {
      method: "POST",
      headers: {"Authorization": `Bearer ${token}`, "Content-Type": "application/json"},
      body: JSON.stringify({q: text, target, format: "text"})
    });
    if (!res.ok) throw new Error(`translate ${target} ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const data = await res.json();
    const t = data?.data?.translations?.[0] || {};
    return {text: String(t.translatedText || ""), from: String(t.detectedSourceLanguage || "")};
  }

  const translateTournamentTopic = onDocumentWritten(
    {
      document: "tournaments/{tid}",
      region: "asia-northeast3"
    },
    async (event) => {
      const after = event.data?.after;
      if (!after?.exists) return;
      const data = after.data() || {};
      const src = String(data.topicText || "").trim();
      const cur = data.topicI18n && typeof data.topicI18n === "object" ? data.topicI18n : null;
      if (cur && String(cur.src || "").trim() === src) return; // 이미 이 글로 번역됨(자기 쓰기 포함)
      if (!src) {
        if (cur) await after.ref.update({topicI18n: FieldValue.delete()});
        return;
      }
      try {
        const token = await getMetadataAccessToken();
        const results = await Promise.all(TOPIC_LANGS.map((lang) => translateText(src, lang, token)));
        const out = {src, at: Date.now()};
        let from = "";
        TOPIC_LANGS.forEach((lang, i) => {
          from = from || results[i].from;
          out[lang] = results[i].text || src;
        });
        out.from = from;
        // 원문 언어는 번역 대신 원문 그대로
        const fromBase = from.split("-")[0];
        if (TOPIC_LANGS.includes(fromBase)) out[fromBase] = src;
        // 그 사이 글이 또 바뀌었으면 쓰지 않는다(다음 트리거가 처리)
        const fresh = await after.ref.get();
        if (String(fresh.data()?.topicText || "").trim() !== src) return;
        await after.ref.update({topicI18n: out});
      } catch (err) {
        console.error("translateTournamentTopic:", event.params.tid, err?.message || err);
      }
    }
  );

  return {translateTournamentTopic};
}

module.exports = {buildTopicTranslator};
