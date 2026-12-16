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

module.exports = {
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
