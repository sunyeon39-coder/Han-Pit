/**
 * 푸시 공통 — 시각 변환, 중복 방지 키, 언어별 문구(ko · en · ja), 알림 본문, 열릴 주소, 죽은 토큰 정리.
 * 배치 알림 · 비상/Break · 딜러 호출 · 대기 순번 알림이 함께 쓴다. (index.js 에서 분리)
 */

function toMillis(v) {
  if (v == null) return 0;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "object" && typeof v.toMillis === "function") return v.toMillis();
  return 0;
}

function buildDedupKey(uid, after) {
  const createdMs = toMillis(after.createdAt);
  const seatId = String(after.seatId || "").trim();
  return `${uid}|${createdMs}|${seatId}`;
}

function buildSeatNotifyTag(uid) {
  const u = String(uid || "").trim();
  return u ? `hanpit-seat-${u}` : "hanpit-seat";
}

const STALE_SEAT_NOTIFY_MAX_AGE_MS = 30 * 60 * 1000;

const PUSH_APP_TITLE = "Han Pit";

/* 푸시 문구 — users/{uid}.lang (화면에서 고른 언어: ko · en · ja) 에 맞춰 보낸다 */
function pushLangOf(userSnap) {
  const l = userSnap && userSnap.exists ? String(userSnap.get("lang") || "").trim() : "";
  return l === "en" || l === "ja" ? l : "ko";
}
const PUSH_TEXT = {
  ko: {
    assigned: "좌석이 배치되었습니다.",
    changed: (b) => `[배치 변경] ${b}`,
    cancelled: (b) => `[배치 취소] ${b} 배치가 취소되었습니다. 대기로 돌아가세요.`,
    emergency: "비상",
    breakKind: "Break",
    seat: "좌석",
    alertBody: (d, k) => `${d} — ${k} 표시`,
    operator: "운영자",
    call: (who) => `[호출] ${who} 님이 호출했습니다. 운영석으로 와 주세요.`,
    queueTurn: (n) => `[대기 ${n}번째] 곧 배치될 수 있어요. 가까이에서 기다려 주세요.`
  },
  en: {
    assigned: "You have been assigned a seat.",
    changed: (b) => `[Seat changed] ${b}`,
    cancelled: (b) => `[Cancelled] Your assignment to ${b} was cancelled. Please return to the waiting list.`,
    emergency: "Emergency",
    breakKind: "Break",
    seat: "Seat",
    alertBody: (d, k) => `${d} — ${k} flagged`,
    operator: "Operator",
    call: (who) => `[Call] ${who} is calling you. Please come to the operations desk.`,
    queueTurn: (n) => `[Queue #${n}] You may be seated soon. Please stay nearby.`
  },
  ja: {
    assigned: "席が配置されました。",
    changed: (b) => `[配置変更] ${b}`,
    cancelled: (b) => `[配置取消] ${b} の配置は取り消されました。待機に戻ってください。`,
    emergency: "緊急",
    breakKind: "Break",
    seat: "席",
    alertBody: (d, k) => `${d} — ${k}表示`,
    operator: "運営者",
    call: (who) => `[呼び出し] ${who}さんが呼んでいます。運営席へ来てください。`,
    queueTurn: (n) => `[待機 ${n}番目] まもなく配置される可能性があります。近くでお待ちください。`
  }
};

function cardIdFromEventInstanceId(value = "") {
  const id = String(value || "").trim();
  if (!id) return "";
  const parts = id.split("~");
  if (parts.length !== 3) return "";
  const cardId = String(parts[1] || "").trim();
  return cardId || "";
}

function resolveSeatPushCardLabel(after = {}) {
  const eventId = String(after.eventId || "").trim();
  let label = String(after.eventTitle || "").trim();
  if (label.includes("~")) {
    const fromTitle = cardIdFromEventInstanceId(label);
    if (fromTitle) return fromTitle;
  }
  const fromEventId = cardIdFromEventInstanceId(eventId);
  if (fromEventId) return fromEventId;
  if (label && label !== eventId) return label;
  return eventId;
}

function buildSeatAssignedPushBody(after = {}, lang = "ko") {
  const eventTitle = resolveSeatPushCardLabel(after);
  const seatLabel = String(after.seatLabel || after.seatId || "").trim();
  if (eventTitle && seatLabel) {
    return `${eventTitle} / Seat ${seatLabel}`;
  }
  if (eventTitle) return `${eventTitle} / Seat`;
  if (seatLabel) return `Seat ${seatLabel}`;

  const msg = String(after.message || "").trim();
  if (msg) {
    const stripped = msg
      .replace(/\s*에 배치되었습니다\.?\s*$/u, "")
      .replace(/^배치\s*알림\s*[:：]?\s*/u, "")
      .trim();
    if (stripped && !/^Seat에 배치되었습니다\.?$/i.test(stripped)) {
      return stripped;
    }
  }
  return (PUSH_TEXT[lang] || PUSH_TEXT.ko).assigned;
}

function resolveTargetUrlForPush(raw) {
  const u = String(raw || "").trim() || "./global-layout.html";
  const origin = String(process.env.APP_ORIGIN || "").trim();
  if (!origin) return u;
  try {
    const base = origin.endsWith("/") ? origin.slice(0, -1) : origin;
    return new URL(u, `${base}/`).href;
  } catch (_) {
    return u;
  }
}

/**
 * FCM 이 "등록 안 된 토큰"이라고 하면 토큰을 비우고, 죽은 토큰을 따로 적어 둔다.
 * 앱은 다음에 켤 때 휴대폰에 남은 토큰이 이것과 같으면 버리고 새로 받는다
 * (안 그러면 같은 죽은 토큰을 다시 저장해 알림이 영영 안 간다).
 */
function deadTokenWrite(token) {
  return {fcmToken: "", fcmTokenDead: String(token || ""), fcmTokenDeadAt: Date.now()};
}

/* ── 기기 여러 대 ─────────────────────────────────────────────────────────────
 * 예전엔 users/{uid}.fcmToken 하나만 저장해, 같은 계정으로 알림을 켠 기기가 둘 이상이면
 * 마지막으로 연 기기만 알림을 받았다(휴대폰 + 태블릿, 새 휴대폰 등). 이제 화면이
 * fcmTokens.{키} = {token, at} 에도 저장하고, 서버는 최근 기기 몇 대에 모두 보낸다.
 * fcmToken 은 예전 화면·코드와 맞추려고 "마지막 기기"로 계속 둔다. (2026-12-31)
 */
const MAX_PUSH_DEVICES = 5;

/** 토큰 → fcmTokens 맵 키 (js/shared/fcm-web-push.js 의 pushTokenKey 와 같아야 한다) */
function pushTokenKey(token) {
  return "t_" + String(token || "").slice(-40).replace(/[^A-Za-z0-9_]/g, "_");
}

/** 보낼 토큰 — 마지막 기기 먼저, 그다음 최근 순. 죽은 토큰·중복 제외, 최대 MAX_PUSH_DEVICES */
function userPushTokens(data = {}) {
  const dead = new Set([String(data.fcmTokenDead || "").trim()].filter(Boolean));
  const deadKeys = data.fcmTokensDead && typeof data.fcmTokensDead === "object" ? data.fcmTokensDead : {};
  const out = [];
  const add = (t) => {
    const tok = String(t || "").trim();
    if (!tok || dead.has(tok) || deadKeys[pushTokenKey(tok)] || out.includes(tok)) return;
    out.push(tok);
  };
  add(data.fcmToken);
  const map = data.fcmTokens && typeof data.fcmTokens === "object" ? data.fcmTokens : {};
  Object.values(map)
    .filter((v) => v && typeof v === "object")
    .sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0))
    .forEach((v) => add(v.token));
  return out.slice(0, MAX_PUSH_DEVICES);
}

function isDeadTokenError(err) {
  const code = String((err && err.code) || "");
  return code === "messaging/invalid-registration-token" || code === "messaging/registration-token-not-registered";
}

/** 죽은 토큰들을 지우는 users 문서 merge 쓰기 */
function deadTokensWrite(data = {}, tokens = [], FieldValue) {
  const now = Date.now();
  const w = {fcmTokens: {}, fcmTokensDead: {}, fcmTokenDead: String(tokens[tokens.length - 1] || ""), fcmTokenDeadAt: now};
  for (const t of tokens) {
    const k = pushTokenKey(t);
    w.fcmTokens[k] = FieldValue.delete();
    w.fcmTokensDead[k] = now;
  }
  if (tokens.includes(String(data.fcmToken || "").trim())) w.fcmToken = "";
  return w;
}

/**
 * 한 사람의 모든 기기에 같은 메시지를 보낸다.
 * @returns {Promise<{tokens:number, sent:number, dead:number, error:any}>}
 *   error 는 한 대도 못 보냈고 죽은 토큰 말고 다른 이유(일시 오류)로 실패했을 때만 — 호출한 쪽이 재시도 판단
 */
async function sendToUserDevices(messaging, userRef, data, message, FieldValue) {
  const tokens = userPushTokens(data || {});
  if (!tokens.length) return {tokens: 0, sent: 0, dead: 0, error: null};
  const results = await Promise.allSettled(tokens.map((token) => messaging.send({...message, token})));
  const dead = [];
  let sent = 0;
  let error = null;
  results.forEach((r, i) => {
    if (r.status === "fulfilled") sent++;
    else if (isDeadTokenError(r.reason)) dead.push(tokens[i]);
    else error = error || r.reason;
  });
  if (dead.length) {
    await userRef.set(deadTokensWrite(data || {}, dead, FieldValue), {merge: true}).catch((e) => {
      console.error("[push] dead token cleanup failed", userRef.path, e && e.message);
    });
  }
  return {tokens: tokens.length, sent, dead: dead.length, error: sent ? null : error};
}

module.exports = {
  MAX_PUSH_DEVICES,
  pushTokenKey,
  userPushTokens,
  isDeadTokenError,
  deadTokensWrite,
  sendToUserDevices,
  toMillis,
  buildDedupKey,
  buildSeatNotifyTag,
  STALE_SEAT_NOTIFY_MAX_AGE_MS,
  PUSH_APP_TITLE,
  pushLangOf,
  PUSH_TEXT,
  cardIdFromEventInstanceId,
  resolveSeatPushCardLabel,
  buildSeatAssignedPushBody,
  resolveTargetUrlForPush,
  deadTokenWrite
};
