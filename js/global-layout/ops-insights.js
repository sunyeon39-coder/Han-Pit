/**
 * 운영 보조 창 두 개 (관리자 전용, 읽기 + 임시 배치만 — Firestore 에 직접 쓰지 않는다)
 *
 * 1) 교대 추천: 빈 Seat 먼저, 그다음 오래 앉은 Seat 순으로(앉은 시간 제한 없음) 오래 기다린 대기자와 짝지어 보여주고,
 *    고른 줄만 "임시 배치"(stagePendingSeatAssignment)한다. 실제 저장은 기존 배치확인/즉시확인.
 * 2) 오늘 근무 요약: 운영일(06:00 시작) 기준으로 각 좌석의 seatHistory + 현재 착석을 합쳐
 *    사람별 총 근무 시간·배치 횟수·최장 연속·현재 상태를 보여준다.
 *    seatHistory 는 좌석당 최근 40건만 남고 삭제된 좌석은 global_seats_archive 에서 합친다. "대략치"임을 표시한다.
 */
import { GL } from "./state.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import { escapeHtml, seatCanvasDigitsOnly } from "./utils.js";
import { getCurrentTournamentWaiting } from "./waiting.js";
import { stagePendingSeatAssignment } from "./pending-seat-assignments.js";
import { renderSeats, renderWaiting } from "./panel-ui.js";
import { describeChainPlan } from "./rotation-chain.js";
import { showToast } from "../shared/toast.js";
import { MIN, fmtShort } from "./ops-insights-format.js";
import { hasActiveRotationChains, computeRotationSuggestions } from "./ops-rotation-suggest.js";
import { computeWorkSummary, refreshArchivedSeats } from "./ops-work-summary.js";
import { exportWorkReport } from "./ops-work-report.js";

// 예전 import 경로 유지
export { computeRotationSuggestions } from "./ops-rotation-suggest.js";
export { operationalDayStartMs, computeWorkSummary } from "./ops-work-summary.js";
export { exportWorkReport } from "./ops-work-report.js";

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

/* ---------------- 1) 교대 추천 ---------------- */

/** 추천 종류 필터 — 빈 Seat 채우기(fill) / 오래 앉은 Seat 교대(swap). 기기별로 기억 */
const ROT_FILTER_KEY = "hanpit.rotationFilter";
let rotFilter = loadRotFilter();

function loadRotFilter() {
  try {
    const v = JSON.parse(localStorage.getItem(ROT_FILTER_KEY) || "null");
    if (v && typeof v === "object") return { fill: v.fill !== false, swap: v.swap !== false, rotation: v.rotation === true };
  } catch {
    /* ignore */
  }
  return { fill: true, swap: true, rotation: false };
}

function saveRotFilter() {
  try {
    localStorage.setItem(ROT_FILTER_KEY, JSON.stringify(rotFilter));
  } catch {
    /* ignore */
  }
}


let lastSuggestions = [];

function rotationFilterHtml() {
  const active = hasActiveRotationChains();
  const rotOn = rotFilter.rotation && active;
  return `
    <div class="gl-rot-filter" role="group" aria-label="추천 종류">
      <label class="gl-rot-filter__opt"><input type="checkbox" data-rot-filter="fill" ${rotFilter.fill ? "checked" : ""} />빈 Seat 채우기</label>
      <label class="gl-rot-filter__opt ${rotOn ? "is-disabled" : ""}"><input type="checkbox" data-rot-filter="swap" ${rotFilter.swap && !rotOn ? "checked" : ""} ${rotOn ? "disabled" : ""} />오래 앉은 Seat 교대</label>
      <label class="gl-rot-filter__opt gl-rot-filter__opt--rotation ${active ? "" : "is-disabled"}" title="${active ? "로테이션 체인의 ▶ 시작 Seat 에서만 교대" : "로테이션 설정에서 체인을 켜야 쓸 수 있습니다"}"><input type="checkbox" data-rot-filter="rotation" ${rotOn ? "checked" : ""} ${active ? "" : "disabled"} />▶ 로테이션 시작 Seat</label>
    </div>`;
}

function rotationBodyHtml() {
  const { suggestions, waitingCount, rotationMode, skippedForGame, reservedLeft } = computeRotationSuggestions(Date.now(), rotFilter);
  const gameNotes = [];
  if (skippedForGame) gameNotes.push(`게임 태그가 맞는 대기자가 없어 게임 테이블 ${skippedForGame}석은 추천에서 뺐어요.`);
  if (reservedLeft) gameNotes.push(`게임 태그 딜러 ${reservedLeft}명은 게임 테이블용으로 대기에 남겨 뒀어요.`);
  const gameNote = gameNotes.length
    ? `<p class="gl-rot-game-note">${gameNotes.map(escapeHtml).join("<br />")}</p>`
    : "";
  const swapOn = rotationMode || rotFilter.swap;
  lastSuggestions = suggestions;
  if (!suggestions.length) {
    let why;
    if (!rotFilter.fill && !swapOn) why = "추천 종류를 하나 이상 선택하세요.";
    else if (!waitingCount) why = "배치할 수 있는 대기자가 없습니다. (BLOCK·임시 배치된 사람 제외)";
    else if (!swapOn) why = rotationMode ? "비어 있는 ▶ 시작 Seat 이 없습니다." : "빈 Seat 이 없습니다.";
    else if (!rotFilter.fill) why = rotationMode ? "교대할 수 있는 ▶ 시작 Seat 이 없습니다." : "교대할 수 있는 착석 Seat 이 없습니다.";
    else why = rotationMode ? "비어 있는 ▶ 시작 Seat 도, 교대할 수 있는 ▶ 시작 Seat 도 없습니다." : "빈 Seat 도, 교대할 수 있는 착석 Seat 도 없습니다.";
    return `${rotationFilterHtml()}${gameNote}<p class="gl-insight-empty">${escapeHtml(why)}</p>`;
  }
  const timeTone = (ms) => (ms >= 60 * MIN ? "is-long" : ms >= 30 * MIN ? "is-mid" : "");
  const rowHtml = (x, i) => {
    const s = x.seat;
    const cur = String(s.person || "").trim();
    const seatNo = seatCanvasDigitsOnly(s?.label, s?.no) || String(s?.label ?? s?.no ?? "").trim() || "-";
    const out =
      x.kind === "fill"
        ? `<span class="gl-rot-out is-empty"><span class="gl-rot-name">STANDBY</span></span>`
        : `<span class="gl-rot-out"><span class="gl-rot-name">${escapeHtml(cur)}</span><span class="gl-rot-time ${timeTone(x.seatedMs)}">${escapeHtml(fmtShort(x.seatedMs))}</span></span>`;
    const chain = x.plan
      ? `<span class="gl-rot-chain"><span class="gl-rot-chain__tag">▶ 로테이션${x.plan.chainName ? ` · ${escapeHtml(x.plan.chainName)}` : ""}</span><span class="gl-rot-chain__moves">${escapeHtml(describeChainPlan(x.plan))}</span></span>`
      : "";
    return `
        <label class="gl-rot-row">
          <input type="checkbox" class="gl-rot-check" data-rot-idx="${i}" checked />
          <span class="gl-rot-seat"><small>SEAT</small>${escapeHtml(seatNo)}${x.game ? `<em class="gl-game-chip">${escapeHtml(x.game)}</em>` : ""}</span>
          ${out}
          <span class="gl-rot-go" aria-hidden="true">→</span>
          <span class="gl-rot-in"><span class="gl-rot-name">${escapeHtml(String(x.waiting.name || x.waiting.uid || "-"))}</span><span class="gl-rot-wait">대기 ${escapeHtml(fmtShort(x.waitMs))}</span></span>
          ${chain}
        </label>`;
  };
  const indexed = suggestions.map((x, i) => ({ x, i }));
  const section = (title, items, tone) =>
    items.length
      ? `<section class="gl-rot-section ${tone}">
          <div class="gl-rot-section__head"><span>${escapeHtml(title)}</span><b>${items.length}</b></div>
          <div class="gl-rot-list">${items.map(({ x, i }) => rowHtml(x, i)).join("")}</div>
        </section>`
      : "";
  const swapTitle = rotationMode ? "▶ 로테이션 시작 Seat 교대" : "오래 앉은 순 교대";
  const swapHow = rotationMode ? "로테이션 ▶ 시작 Seat" : "오래 앉은 순";
  const fillHow = rotationMode ? "빈 ▶ 시작 Seat" : "빈 Seat";
  const how = rotFilter.fill && swapOn ? `${fillHow} → ${swapHow}` : rotFilter.fill ? fillHow : swapHow;
  return `
    ${rotationFilterHtml()}
    <div class="gl-rot-summary">
      <label class="gl-rot-all"><input type="checkbox" class="gl-rot-check" data-rot-all checked />전체 선택</label>
      <span class="gl-rot-summary__meta">${escapeHtml(how)} · 오래 기다린 대기자부터 · 저장은 배치확인에서</span>
    </div>
    ${gameNote}
    ${section(rotationMode ? "빈 ▶ 시작 Seat 채우기" : "빈 Seat 채우기", indexed.filter(({ x }) => x.kind === "fill"), "is-fill")}
    ${section(swapTitle, indexed.filter(({ x }) => x.kind !== "fill"), rotationMode ? "is-rotation" : "is-swap")}`;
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
  const total = modalEl.querySelectorAll("input[data-rot-idx]").length;
  const all = modalEl.querySelector("input[data-rot-all]");
  if (all) {
    all.checked = n > 0 && n === total;
    all.indeterminate = n > 0 && n < total;
  }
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
    <p class="gl-insight-hint">${escapeHtml(startLabel)} (운영일 시작)부터 · ${list.length}명 · 평균 ${escapeHtml(fmtShort(avgMs))} · 좌석 이력 기준 대략치(좌석당 최근 40건, 삭제된 Seat 포함)</p>
    <div class="gl-ws-wrap">
      <table class="gl-ws-table">
        <thead><tr>${th("name", "이름")}${th("total", "오늘 근무")}${th("sessions", "배치")}<th>최장 연속</th>${th("status", "지금")}</tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

export function openWorkSummaryModal() {
  if (!canManageGlobalLayoutOps()) return;
  openModal(
    "summary",
    "오늘 근무 요약",
    summaryBodyHtml(),
    `<button type="button" class="pill-inline" id="glWsExportBtn" title="요약 + 배치 상세 두 시트">엑셀 내보내기</button>
     <button type="button" class="pill-inline" data-insight-close>닫기</button>`
  );
  // 삭제된 Seat 이력을 읽어 오면 한 번 더 그린다
  void refreshArchivedSeats().then(() => {
    if (modalKind === "summary" && modalEl) setModalBody(summaryBodyHtml());
  });
  // 열려 있는 동안 1분마다 갱신 (스크롤 위치 유지)
  tickTimer = window.setInterval(async () => {
    if (modalKind !== "summary" || !modalEl) return;
    await refreshArchivedSeats();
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
  const exportBtn = el.closest("#glWsExportBtn");
  if (exportBtn) {
    exportBtn.disabled = true;
    void exportWorkReport()
      .catch((err) => {
        console.error("exportWorkReport:", err);
        alert("엑셀 내보내기에 실패했습니다.");
      })
      .finally(() => {
        exportBtn.disabled = false;
      });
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
  const el = e.target instanceof Element ? e.target : null;
  if (!el) return;
  if (el.matches("input[data-rot-idx]")) {
    updateRotationApplyCount();
    return;
  }
  if (el.matches("input[data-rot-all]")) {
    modalEl?.querySelectorAll("input[data-rot-idx]").forEach((cb) => (cb.checked = el.checked));
    updateRotationApplyCount();
    return;
  }
  const kind = el.matches("input[data-rot-filter]") ? el.getAttribute("data-rot-filter") : "";
  if (kind === "fill" || kind === "swap" || kind === "rotation") {
    rotFilter = { ...rotFilter, [kind]: el.checked };
    saveRotFilter();
    if (modalKind === "rotation") setModalBody(rotationBodyHtml(), rotationFootHtml());
  }
}
