/**
 * 운영 보조 창 두 개 (관리자 전용, 읽기 + 임시 배치만 — Firestore 에 직접 쓰지 않는다)
 *
 * 1) 교대 추천: 빈 Seat 먼저, 그다음 오래 앉은 Seat 순으로 오래 기다린 대기자와 짝지어 보여주고,
 *    고른 줄만 "임시 배치"(stagePendingSeatAssignment)한다. 실제 저장은 기존 배치확인/즉시확인.
 * 2) 오늘 근무 요약: 운영일(06:00 시작) 기준으로 각 좌석의 seatHistory + 현재 착석을 합쳐
 *    사람별 총 근무 시간·배치 횟수·최장 연속·현재 상태를 보여준다.
 *    seatHistory 는 좌석당 최근 40건만 남고 삭제된 좌석 이력은 빠지므로 "대략치"임을 표시한다.
 */
import { GL } from "./state.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import {
  escapeHtml,
  isEmptyPerson,
  seatCanvasDigitsOnly,
  getGlobalSeatSeatedAtMs,
  isPersonInPostSwapGrace,
  toMillis
} from "./utils.js";
import {
  getCurrentTournamentWaiting,
  partitionWaitingForMobileDisplay,
  getWaitingDisplayStartMs
} from "./waiting.js";
import { stagePendingSeatAssignment } from "./pending-seat-assignments.js";
import { getRemoteStagedForSeat, getRemoteStagedForWaiting } from "./remote-staged-seats.js";
import { seatAlertKind } from "../shared/seat-alert.js";
import { renderSeats, renderWaiting } from "./panel-ui.js";
import { showToast } from "../shared/toast.js";

const MIN = 60 * 1000;
/** 이보다 짧게 앉은 Seat 은 교대 추천에서 뺀다 */
const ROTATION_MIN_SEATED_MS = 30 * MIN;
const OP_DAY_START_HOUR = 6;

/* ---------------- 공통 모달 ---------------- */

let modalEl = null;
let modalKind = "";
let tickTimer = 0;

function closeModal() {
  if (tickTimer) clearInterval(tickTimer);
  tickTimer = 0;
  modalEl?.remove();
  modalEl = null;
  modalKind = "";
  document.removeEventListener("keydown", onModalKeydown, true);
}

function onModalKeydown(e) {
  if (e.key === "Escape" && modalEl) {
    e.stopPropagation();
    closeModal();
  }
}

function openModal(kind, title, bodyHtml, footHtml = "") {
  closeModal();
  modalKind = kind;
  modalEl = document.createElement("div");
  modalEl.className = "gl-insight-modal";
  modalEl.setAttribute("role", "dialog");
  modalEl.setAttribute("aria-modal", "true");
  modalEl.innerHTML = `
    <div class="gl-insight-modal__backdrop" data-insight-close></div>
    <div class="gl-insight-modal__card">
      <div class="gl-insight-modal__head">
        <h2 class="gl-insight-modal__title">${escapeHtml(title)}</h2>
        <button type="button" class="gl-insight-modal__x" data-insight-close aria-label="닫기">✕</button>
      </div>
      <div class="gl-insight-modal__body">${bodyHtml}</div>
      ${footHtml ? `<div class="gl-insight-modal__foot">${footHtml}</div>` : ""}
    </div>
  `;
  modalEl.addEventListener("click", onModalClick);
  modalEl.addEventListener("change", onModalChange);
  document.body.appendChild(modalEl);
  document.addEventListener("keydown", onModalKeydown, true);
}

function setModalBody(bodyHtml, footHtml) {
  if (!modalEl) return;
  const body = modalEl.querySelector(".gl-insight-modal__body");
  if (body) body.innerHTML = bodyHtml;
  const foot = modalEl.querySelector(".gl-insight-modal__foot");
  if (foot && footHtml !== undefined) foot.innerHTML = footHtml;
}

function fmtShort(ms) {
  const totalMin = Math.floor(Math.max(0, ms) / MIN);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h ? `${h}시간 ${m}분` : `${m}분`;
}

function seatLabel(s) {
  return `SEAT ${seatCanvasDigitsOnly(s?.label, s?.no) || String(s?.label ?? s?.no ?? "").trim() || "-"}`;
}

function personKey({ uid = "", name = "" } = {}) {
  const u = String(uid || "").trim();
  if (u) return `u:${u}`;
  return `n:${String(name || "").trim()}`;
}

/* ---------------- 1) 교대 추천 ---------------- */

/** 지금 상태로 추천 목록 계산 — [{ seat, waiting, kind: "fill"|"swap", seatedMs, waitMs }] */
export function computeRotationSuggestions(nowMs = Date.now()) {
  const seats = Array.isArray(GL.globalSeats) ? GL.globalSeats : [];
  const pendingWids = new Set(
    [...GL.pendingSeatAssignments.values()].map((p) => String(p?.waiting?.id || "").trim()).filter(Boolean)
  );

  const { normal } = partitionWaitingForMobileDisplay(getCurrentTournamentWaiting());
  const waiting = normal.filter((w) => {
    const wid = String(w?.id || "").trim();
    if (!wid || pendingWids.has(wid)) return false;
    if (getRemoteStagedForWaiting(wid).length) return false;
    return !isPersonInPostSwapGrace(seats, { uid: w.uid, name: w.name });
  });

  const usable = seats.filter((s) => {
    const sid = String(s?.seatId || "").trim();
    if (!sid) return false;
    if (GL.pendingSeatAssignments.has(sid)) return false;
    if (getRemoteStagedForSeat(sid).length) return false;
    if (!isEmptyPerson(String(s?.incomingPerson || "").trim())) return false; // 이미 교대 예정
    if (seatAlertKind(s)) return false; // 비상/Break 표시 중인 좌석은 사람이 판단
    return true;
  });

  const empty = usable
    .filter((s) => isEmptyPerson(String(s?.person || "").trim()))
    .sort((a, b) => String(a.label ?? a.no ?? "").localeCompare(String(b.label ?? b.no ?? ""), "ko", { numeric: true }));
  const longSeated = usable
    .filter((s) => !isEmptyPerson(String(s?.person || "").trim()))
    .map((s) => ({ s, seatedMs: nowMs - (getGlobalSeatSeatedAtMs(s) || nowMs) }))
    .filter((x) => x.seatedMs >= ROTATION_MIN_SEATED_MS)
    .sort((a, b) => b.seatedMs - a.seatedMs);

  const out = [];
  let wi = 0;
  for (const s of empty) {
    if (wi >= waiting.length) break;
    const w = waiting[wi++];
    out.push({ seat: s, waiting: w, kind: "fill", seatedMs: 0, waitMs: nowMs - getWaitingDisplayStartMs(w) });
  }
  for (const { s, seatedMs } of longSeated) {
    if (wi >= waiting.length) break;
    const w = waiting[wi++];
    out.push({ seat: s, waiting: w, kind: "swap", seatedMs, waitMs: nowMs - getWaitingDisplayStartMs(w) });
  }
  return { suggestions: out, waitingCount: waiting.length, longSeatedCount: longSeated.length, emptyCount: empty.length };
}

let lastSuggestions = [];

function rotationBodyHtml() {
  const { suggestions, waitingCount } = computeRotationSuggestions();
  lastSuggestions = suggestions;
  if (!suggestions.length) {
    const why = !waitingCount
      ? "배치할 수 있는 대기자가 없습니다. (BLOCK·임시 배치된 사람 제외)"
      : "빈 Seat 이 없고, 30분 이상 앉아 있는 Seat 도 없습니다.";
    return `<p class="gl-insight-empty">${escapeHtml(why)}</p>`;
  }
  const rows = suggestions
    .map((x, i) => {
      const s = x.seat;
      const cur = String(s.person || "").trim();
      const left =
        x.kind === "fill"
          ? `<span class="gl-rot-seat">${escapeHtml(seatLabel(s))}</span><span class="gl-rot-cur is-empty">빈 자리</span>`
          : `<span class="gl-rot-seat">${escapeHtml(seatLabel(s))}</span><span class="gl-rot-cur">${escapeHtml(cur)}</span><span class="gl-rot-time ${x.seatedMs >= 60 * MIN ? "is-long" : ""}">${escapeHtml(fmtShort(x.seatedMs))}</span>`;
      return `
        <label class="gl-rot-row">
          <input type="checkbox" data-rot-idx="${i}" checked />
          <span class="gl-rot-left">${left}</span>
          <span class="gl-rot-arrow" aria-hidden="true">→</span>
          <span class="gl-rot-right"><span class="gl-rot-next">${escapeHtml(String(x.waiting.name || x.waiting.uid || "-"))}</span><span class="gl-rot-wait">대기 ${escapeHtml(fmtShort(x.waitMs))}</span></span>
        </label>`;
    })
    .join("");
  return `
    <p class="gl-insight-hint">빈 Seat 먼저, 그다음 오래 앉은 순(30분 이상)으로 오래 기다린 대기자를 짝지었습니다. 고른 줄만 임시 배치되고, 저장은 배치확인에서 합니다.</p>
    <div class="gl-rot-list">${rows}</div>`;
}

function rotationFootHtml() {
  const n = lastSuggestions.length;
  return `
    <button type="button" class="pill-inline" data-insight-close>닫기</button>
    <button type="button" class="pill-inline primary" id="glRotApplyBtn" ${n ? "" : "disabled"}>선택 임시 배치 (${n})</button>`;
}

export function openRotationSuggestModal() {
  if (!canManageGlobalLayoutOps()) return;
  const body = rotationBodyHtml();
  openModal("rotation", "교대 추천", body, rotationFootHtml());
}

function updateRotationApplyCount() {
  if (!modalEl || modalKind !== "rotation") return;
  const n = modalEl.querySelectorAll("input[data-rot-idx]:checked").length;
  const btn = modalEl.querySelector("#glRotApplyBtn");
  if (btn) {
    btn.textContent = `선택 임시 배치 (${n})`;
    btn.disabled = n === 0;
  }
}

function applyRotationSelection() {
  if (!modalEl) return;
  const idxs = [...modalEl.querySelectorAll("input[data-rot-idx]:checked")]
    .map((el) => Number(el.getAttribute("data-rot-idx")))
    .filter((i) => Number.isInteger(i) && lastSuggestions[i]);
  let staged = 0;
  for (const i of idxs) {
    const { seat, waiting } = lastSuggestions[i];
    if (stagePendingSeatAssignment(String(seat.seatId || "").trim(), waiting)) staged += 1;
  }
  closeModal();
  if (staged) {
    renderSeats(GL.globalSeats);
    renderWaiting(getCurrentTournamentWaiting());
    showToast(`${staged}건 임시 배치했습니다. 배치확인을 눌러 저장하세요.`);
  }
}

/* ---------------- 2) 오늘 근무 요약 ---------------- */

/** 운영일 시작(06:00 KST) ms — 06시 전이면 전날 06시 */
export function operationalDayStartMs(nowMs = Date.now()) {
  const KST = 9 * 60 * MIN; // Asia/Seoul — 서머타임 없음
  const local = new Date(nowMs + KST);
  let start = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), OP_DAY_START_HOUR) - KST;
  if (start > nowMs) start -= 24 * 60 * MIN;
  return start;
}

export function computeWorkSummary(nowMs = Date.now()) {
  const dayStart = operationalDayStartMs(nowMs);
  const seats = Array.isArray(GL.globalSeats) ? GL.globalSeats : [];
  const people = new Map();

  const touch = ({ uid, name }) => {
    const key = personKey({ uid, name });
    if (!people.has(key)) {
      people.set(key, {
        key,
        name: String(name || "").trim() || "-",
        totalMs: 0,
        sessions: 0,
        longestMs: 0,
        lastLeftAt: 0,
        status: "",
        statusMs: 0,
        statusSort: 2
      });
    }
    const p = people.get(key);
    if (name && p.name === "-") p.name = String(name).trim();
    return p;
  };

  const addSession = (p, from, to) => {
    const a = Math.max(Number(from) || 0, dayStart);
    const b = Math.min(Number(to) || 0, nowMs);
    if (!(b > a)) return;
    p.totalMs += b - a;
    p.sessions += 1;
    p.longestMs = Math.max(p.longestMs, b - a);
  };

  for (const s of seats) {
    const history = Array.isArray(s?.seatHistory) ? s.seatHistory : [];
    for (const h of history) {
      if (!h || isEmptyPerson(String(h.person || "").trim())) continue;
      const leftAt = toMillis(h.leftAt);
      if (!leftAt || leftAt < dayStart) continue;
      const p = touch({ uid: h.personUid, name: h.person });
      addSession(p, toMillis(h.seatedAt) || leftAt, leftAt);
      p.lastLeftAt = Math.max(p.lastLeftAt, leftAt);
    }
    const person = String(s?.person || "").trim();
    if (!isEmptyPerson(person)) {
      const p = touch({ uid: s.personUid, name: person });
      const seatedAt = getGlobalSeatSeatedAtMs(s) || nowMs;
      addSession(p, seatedAt, nowMs);
      p.status = `${seatLabel(s)} 근무`;
      p.statusMs = nowMs - seatedAt;
      p.statusSort = 0;
    }
  }

  for (const w of getCurrentTournamentWaiting()) {
    const p = touch({ uid: w.uid, name: w.name });
    if (p.statusSort === 0) continue;
    p.status = "대기";
    p.statusMs = nowMs - getWaitingDisplayStartMs(w);
    p.statusSort = 1;
  }

  const list = [...people.values()];
  list.sort((a, b) => b.totalMs - a.totalMs || a.name.localeCompare(b.name, "ko"));
  // 평균은 오늘 한 번이라도 근무한 사람 기준 — 막 출근한 0분 인원이 평균을 끌어내려 "많음"이 남발되지 않게
  const worked = list.filter((p) => p.totalMs > 0);
  const avgMs = worked.length ? worked.reduce((acc, p) => acc + p.totalMs, 0) / worked.length : 0;
  return { list, dayStart, avgMs };
}

let summarySort = "total";

function summaryBodyHtml() {
  const nowMs = Date.now();
  const { list, dayStart, avgMs } = computeWorkSummary(nowMs);
  if (!list.length) return `<p class="gl-insight-empty">오늘 근무 기록이 없습니다.</p>`;
  const sorted = [...list];
  if (summarySort === "sessions") sorted.sort((a, b) => b.sessions - a.sessions || b.totalMs - a.totalMs);
  else if (summarySort === "name") sorted.sort((a, b) => a.name.localeCompare(b.name, "ko"));
  else if (summarySort === "status") sorted.sort((a, b) => a.statusSort - b.statusSort || b.statusMs - a.statusMs);
  const maxMs = Math.max(...list.map((p) => p.totalMs), 1);
  const startLabel = new Intl.DateTimeFormat("ko-KR", {
    timeZone: "Asia/Seoul",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).format(new Date(dayStart));
  const rows = sorted
    .map((p) => {
      const pct = Math.round((p.totalMs / maxMs) * 100);
      const heavy = avgMs > 0 && p.totalMs > avgMs * 1.3 && p.totalMs - avgMs > 30 * MIN;
      const statusCls = p.statusSort === 0 ? "is-seated" : p.statusSort === 1 ? "is-waiting" : "is-off";
      const statusText = p.status
        ? `${escapeHtml(p.status)} <span class="gl-ws-status-time">${escapeHtml(fmtShort(p.statusMs))}</span>`
        : "—";
      return `
        <tr class="${heavy ? "is-heavy" : ""}">
          <td class="gl-ws-name">${escapeHtml(p.name)}${heavy ? ` <span class="gl-ws-flag" title="평균보다 많이 근무">많음</span>` : ""}</td>
          <td class="gl-ws-total">
            <span class="gl-ws-bar"><span style="width:${pct}%"></span></span>
            <span class="gl-ws-num">${escapeHtml(fmtShort(p.totalMs))}</span>
          </td>
          <td class="gl-ws-n">${p.sessions}</td>
          <td class="gl-ws-n">${escapeHtml(p.longestMs ? fmtShort(p.longestMs) : "—")}</td>
          <td class="gl-ws-status ${statusCls}">${statusText}</td>
        </tr>`;
    })
    .join("");
  const th = (key, label) =>
    `<th><button type="button" class="gl-ws-sort ${summarySort === key ? "is-active" : ""}" data-ws-sort="${key}">${label}</button></th>`;
  return `
    <p class="gl-insight-hint">${escapeHtml(startLabel)} (운영일 시작)부터 · ${list.length}명 · 평균 ${escapeHtml(fmtShort(avgMs))} · 좌석 이력 기준 대략치(좌석당 최근 40건, 삭제된 좌석 제외)</p>
    <div class="gl-ws-wrap">
      <table class="gl-ws-table">
        <thead><tr>${th("name", "이름")}${th("total", "오늘 근무")}${th("sessions", "배치")}<th>최장 연속</th>${th("status", "지금")}</tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

export function openWorkSummaryModal() {
  if (!canManageGlobalLayoutOps()) return;
  openModal("summary", "오늘 근무 요약", summaryBodyHtml(), `<button type="button" class="pill-inline" data-insight-close>닫기</button>`);
  // 열려 있는 동안 1분마다 갱신 (스크롤 위치 유지)
  tickTimer = window.setInterval(() => {
    if (modalKind !== "summary" || !modalEl) return;
    const wrap = modalEl.querySelector(".gl-ws-wrap");
    const top = wrap?.scrollTop || 0;
    setModalBody(summaryBodyHtml());
    const next = modalEl.querySelector(".gl-ws-wrap");
    if (next) next.scrollTop = top;
  }, MIN);
}

/* ---------------- 이벤트 ---------------- */

function onModalClick(e) {
  const el = e.target instanceof Element ? e.target : null;
  if (!el) return;
  if (el.closest("[data-insight-close]")) {
    closeModal();
    return;
  }
  if (el.closest("#glRotApplyBtn")) {
    applyRotationSelection();
    return;
  }
  const sortBtn = el.closest("[data-ws-sort]");
  if (sortBtn) {
    summarySort = String(sortBtn.getAttribute("data-ws-sort") || "total");
    setModalBody(summaryBodyHtml());
  }
}

function onModalChange(e) {
  if (e.target instanceof Element && e.target.matches("input[data-rot-idx]")) updateRotationApplyCount();
}
