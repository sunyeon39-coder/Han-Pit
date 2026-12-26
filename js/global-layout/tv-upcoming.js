/** TV 모드 — 곧 바뀔 Seat(교대 예정·즉시확인·체인) 목록 계산과 시간·Seat 글자 (tv-mode.js 에서 분리) */
import { GL } from "./state.js";
import { isEmptyPerson, seatCanvasDigitsOnly, getGlobalSeatSeatedAtMs, toMillis } from "./utils.js";
import { SEAT_SWAP_SETTLE_MS } from "../shared/seat-notification-push.js";
import { chainLetters, getRotationConfig, listChainPreviews } from "./rotation-chain.js";
import { resolveTournamentEventTitle } from "./fs-layout-projection.js";

/** 즉시확인한 교대를 "다음 교대" 맨 위에 "지금"으로 남겨 두는 시간 (평소 교대가 끝난 건 계속 숨김) */
const INSTANT_SHOW_MS = 5 * 60 * 1000;

const MIN = 60 * 1000;

/** 지금 로그인한 근무자 — TV 목록에서 본인 이름을 강조 */
export function myUid() {
  return String(GL.currentUser?.uid || "").trim();
}
export function isMeUid(uid) {
  const me = myUid();
  return Boolean(me) && String(uid || "").trim() === me;
}

/** Seat 의 이벤트 이름 — 이벤트 문서 제목을 한 번 읽어 기억해 두고, 오기 전엔 빈 칸(다음 1초 그리기에 채워짐) */
const eventTitles = new Map();
export function seatEventTitle(s) {
  const eid = String(s?.currentEventId || s?.mappedEventId || "").trim();
  if (!eid) return "";
  if (eventTitles.has(eid)) return eventTitles.get(eid);
  eventTitles.set(eid, "");
  void resolveTournamentEventTitle(eid)
    .then((t) => eventTitles.set(eid, t && t !== eid ? String(t) : ""))
    .catch(() => {});
  return "";
}

export function seatLabel(s) {
  return `SEAT ${seatCanvasDigitsOnly(s?.label, s?.no)}`;
}

export function fmtMinSec(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export function fmtWait(ms) {
  const m = Math.floor(Math.max(0, ms) / MIN);
  if (m < 60) return `${m}분`;
  return `${Math.floor(m / 60)}시간 ${m % 60}분`;
}

export function clockText(now) {
  return new Intl.DateTimeFormat("ko-KR", {
    timeZone: "Asia/Seoul",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).format(new Date(now));
}

/** 같은 사람인가 — uid 가 둘 다 있으면 uid 로, 아니면 이름으로 */
function samePerson(aUid, aName, bUid, bName) {
  const au = String(aUid || "").trim();
  const bu = String(bUid || "").trim();
  if (au && bu) return au === bu;
  const an = String(aName || "").trim();
  return !!an && an === String(bName || "").trim();
}

/**
 * 이 Seat 에서 방금 나간 사람 — 마지막 이력이 [기준 시각 - 10분, 기준 시각 + 5초] 안에 나갔으면 그 기록.
 * 비우기(대기로)·퇴근 뒤 몇 초 지나 새 사람을 앉히면 Seat 는 잠깐 비었을 뿐인데 TV 에 STANDBY 로 보였다 (2026-12-26)
 */
function recentLeaver(s, atMs) {
  const hist = Array.isArray(s?.seatHistory) ? s.seatHistory : [];
  const last = hist[hist.length - 1];
  const name = String(last?.person || "").trim();
  if (!last || isEmptyPerson(name)) return null;
  const left = toMillis(last.leftAt);
  if (!left || left < atMs - SEAT_SWAP_SETTLE_MS || left > atMs + 5000) return null;
  return { name, uid: String(last.personUid || "").trim() };
}

/** 공개된(REVEAL 지난) 교대/새 배치 — 교대 완료까지 남은 시간 순 */
export function computeUpcoming(seats, now) {
  const out = [];
  // 배치확인 즉시 보여준다(공개 5분을 기다리지 않음) — 관리자가 바꾸면 바뀐 대로, 빼면 바로 사라진다
  // 관리자 기기 시계가 TV보다 조금 빨라도(배치확인 시각이 미래로 보여도) 숨기지 않도록 여유를 둔다
  const revealMs = -2 * MIN;
  // 밀어내기 교대 — 체인 구간 하나를 한 줄로: "시작 이름 ▶ 99 › 88 › 100 › ☕ 휴식 딜러"
  const chainPreviews = listChainPreviews({ includePending: false });
  const chainHeads = new Set(chainPreviews.map((p) => p.headSeatId));
  const letters = chainLetters(getRotationConfig().chains);
  for (const p of chainPreviews) {
    const elapsed = now - p.incomingAt;
    if (!p.incomingAt || elapsed < revealMs || elapsed >= SEAT_SWAP_SETTLE_MS) continue;
    const head = seats.find((x) => String(x?.seatId || "") === p.headSeatId);
    if (!head) continue;
    out.push({
      isChain: true,
      letter: letters[String(head.rotationChain?.chainId || "")] || "",
      event: seatEventTitle(head),
      start: String(head.incomingPerson || "").trim(),
      mine: isMeUid(head.incomingPersonUid) || p.moves.some((m) => isMeUid(m.uid)),
      seatNos: [head, ...p.moves.map((m) => m.seat)].map((x) => seatCanvasDigitsOnly(x?.label, x?.no)),
      rest: p.rest?.name || "",
      remainMs: Math.max(0, p.incomingAt + SEAT_SWAP_SETTLE_MS - now)
    });
  }
  // 체인 즉시확인 — 머리 Seat 의 instantChain 기록으로 5분 동안 체인 한 줄("지금")
  for (const s of seats) {
    const ic = freshInstantChain(s, now);
    if (!ic) continue;
    const seatNos = ic.seatIds
      .map((sid) => seats.find((x) => String(x?.seatId || "") === sid))
      .filter(Boolean)
      .map((x) => seatCanvasDigitsOnly(x?.label, x?.no));
    if (!seatNos.length) continue;
    out.push({
      isChain: true,
      instant: true,
      key: `chain|${String(s.seatId || "")}|${ic.at}`,
      letter: letters[ic.chainId] || "",
      event: seatEventTitle(s),
      start: ic.start,
      mine: isMeUid(s.personUid) || ic.seatIds.some((sid) => isMeUid(seats.find((x) => String(x?.seatId || "") === sid)?.personUid)),
      seatNos,
      rest: ic.rest,
      remainMs: -(INSTANT_SHOW_MS - (now - ic.at))
    });
  }
  for (const s of seats) {
    if (s?.instantConfirm === true) {
      // 즉시확인으로 방금 바뀐 자리 — 5분 동안 맨 위에 "지금"으로. 서버 확정(평소 교대)으로 끝난 자리는 숨김.
      const at = freshInstantConfirmAt(s, now);
      if (!at) continue;
      const person = String(s.person || "").trim();
      const left = recentLeaver(s, at);
      const prev = left ? left.name : "";
      // 방금 비웠다가 같은 사람을 다시 앉힌 경우 — 바뀐 게 없으니 "A → A" 로 보여주지 않는다 (2026-12-26)
      if (left && samePerson(left.uid, left.name, s.personUid, person)) continue;
      out.push({
        seat: seatLabel(s),
        event: seatEventTitle(s),
        next: person,
        prev,
        instant: true,
        key: `${String(s.seatId || "")}|${at}`,
        mine: isMeUid(s.personUid),
        // 음수 → 맨 위, 최근 것이 더 위
        remainMs: -(INSTANT_SHOW_MS - (now - at))
      });
      continue;
    }
    if (chainHeads.has(String(s?.seatId || ""))) continue; // 위에서 체인 한 줄로 보여줌
    const incoming = String(s?.incomingPerson || "").trim();
    if (!isEmptyPerson(incoming)) {
      const at = toMillis(s.incomingAt);
      const elapsed = now - at;
      if (!at || elapsed < revealMs || elapsed >= SEAT_SWAP_SETTLE_MS) continue;
      // 이미 그 Seat 에 앉아 있는 사람이 교대 예정으로도 남은 경우 — 본인이 본인과 교대로 보이지 않게
      if (samePerson(s.incomingPersonUid, incoming, s.personUid, s.person)) continue;
      out.push({
        seat: seatLabel(s),
        event: seatEventTitle(s),
        next: incoming,
        mine: isMeUid(s.incomingPersonUid),
        prev: String(s.person || "").trim(),
        remainMs: at + SEAT_SWAP_SETTLE_MS - now
      });
      continue;
    }
    // 빈 Seat 에 새로 배치(교대 아님) — 공개 후 정착 전까지 "착석"으로 보여준다
    const person = String(s?.person || "").trim();
    if (isEmptyPerson(person) || !isEmptyPerson(String(s?.previousPerson || "").trim())) continue;
    const seatedAt = getGlobalSeatSeatedAtMs(s);
    const elapsed = now - seatedAt;
    if (!seatedAt || elapsed < revealMs || elapsed >= SEAT_SWAP_SETTLE_MS) continue;
    // 방금 누가 나간 Seat 면 STANDBY 대신 그 사람 — 같은 사람을 다시 앉힌 거면 바뀐 게 없으니 숨김
    const left = recentLeaver(s, Math.max(seatedAt, Math.min(now, toMillis(s.updatedAt) || seatedAt)));
    if (left && samePerson(left.uid, left.name, s.personUid, person)) continue;
    out.push({ seat: seatLabel(s), event: seatEventTitle(s), next: person, prev: left ? left.name : "", mine: isMeUid(s.personUid), remainMs: seatedAt + SEAT_SWAP_SETTLE_MS - now });
  }
  return out.sort((a, b) => a.remainMs - b.remainMs);
}

/** 즉시확인 시각(5분 안이면) — instantConfirmAt 이 seatedAt 과 같을 때만(뒤이은 서버 확정·재배치와 구분) */
function freshInstantConfirmAt(s, now) {
  const at = Number(s?.instantConfirmAt) || 0;
  if (!at || isEmptyPerson(String(s?.person || "").trim())) return 0;
  if (Math.abs(getGlobalSeatSeatedAtMs(s) - at) > 5000) return 0;
  const ago = now - at;
  return ago >= -5000 && ago < INSTANT_SHOW_MS ? at : 0;
}

/** 체인 즉시확인 기록(5분 안이면) — 머리 Seat 이 그 뒤 다시 바뀌었으면(seatedAt 불일치) 무시 */
function freshInstantChain(s, now) {
  const ic = s?.instantChain;
  const at = Number(ic?.at) || 0;
  if (!at || !Array.isArray(ic.seatIds) || !ic.seatIds.length) return null;
  if (Math.abs(getGlobalSeatSeatedAtMs(s) - at) > 5000) return null;
  const ago = now - at;
  if (ago < -5000 || ago >= INSTANT_SHOW_MS) return null;
  return {
    at,
    chainId: String(ic.chainId || ""),
    start: String(ic.start || "").trim(),
    seatIds: ic.seatIds.map((x) => String(x || "")).filter(Boolean),
    rest: String(ic.rest || "").trim()
  };
}
