import { auth } from "../firebase.js";

import { canShowTournamentOpsUi } from "../shared/tournament-ops-access.js";
import {
  countTournamentOccupiedFromGlobalSeats
} from "../shared/tournament-waiting-queue.js";
import { getTournamentId } from "./core-utils.js";
import { escapeHtml } from "../shared/dom-utils.js";
import { IX, refreshIndexDomRefs } from "./state.js";
import {
  getAttendanceStatusLabel,
  formatDuration,
  formatDatetimeKorean
} from "./dealer-attendance-format.js";
import { isActiveAttendanceStatus, isStaleOperationalDayAttendance } from "../shared/attendance-operational-day.js";
import { getDerivedAttendance, getWorkingMs } from "./dealer-attendance-derived.js";
import { syncIndexOpsToolbar } from "./index-ops-chrome.js";
import { readWorkerStatusCache, saveWorkerStatusCache } from "./worker-status-cache.js";
import { bootstrapIndexDealerOps } from "./index-ops-bootstrap.js";
import { isSeatCheckEnabled, watchSeatCheckEnabled } from "../shared/seat-check-enabled.js";
import { pushNudgeHtml, visiblePushNudgeState } from "../shared/push-nudge.js";
import {
  adminDisplayStatus,
  isPreShiftUid,
  getAdminAttendanceList,
  getFilteredAdminAttendanceList,
  getAdminAttendanceStatusCounts
} from "./dealer-attendance-admin-list.js";

let lastEmptyBootstrapAt = 0;

function syncDealerAdminUiFromDom() {
  const root = IX.dealerOpsMount;
  if (!root) return;

  const searchEl = root.querySelector("[data-dealer-search]");
  if (searchEl) IX.dealerAdminUi.search = String(searchEl.value || "");

  const filterEl = root.querySelector("[data-dealer-filter]");
  if (filterEl) IX.dealerAdminUi.status = String(filterEl.value || "all");

  const sortEl = root.querySelector("[data-dealer-sort]");
  if (sortEl) IX.dealerAdminUi.sort = String(sortEl.value || "name");
}

function getDealerAdminCounts() {
  return getAdminAttendanceStatusCounts({
    // 배치중은 통합배치도 좌석 점유 수와 동일 (목록 assigned 행 수와 다를 수 있음)
    assignedSeatCount: countTournamentOccupiedFromGlobalSeats(IX.dealerGlobalSeats)
  });
}

function renderDealerAdminSummaryHtml(counts) {
  return `
          <div class="dealer-metric">
            <div class="dealer-metric-label">대기</div>
            <div class="dealer-metric-value">${counts.waiting}</div>
          </div>
          <div class="dealer-metric">
            <div class="dealer-metric-label">근무 전</div>
            <div class="dealer-metric-value">${counts.pre_shift || 0}</div>
          </div>
          <div class="dealer-metric dealer-metric--blocked">
            <div class="dealer-metric-label">블락</div>
            <div class="dealer-metric-value">${counts.blocked}</div>
          </div>
          <div class="dealer-metric">
            <div class="dealer-metric-label">배치중</div>
            <div class="dealer-metric-value">${counts.assigned}</div>
          </div>
          <div class="dealer-metric">
            <div class="dealer-metric-label">퇴근</div>
            <div class="dealer-metric-value">${counts.checked_out}</div>
          </div>
          <div class="dealer-metric">
            <div class="dealer-metric-label">미출근</div>
            <div class="dealer-metric-value">${counts.off}</div>
          </div>
        `;
}

function renderDealerAdminListHtml() {
  const baseCount = getAdminAttendanceList().length;
  const list = getFilteredAdminAttendanceList();

  if (!list.length) {
    const emptyText = baseCount
      ? "검색 결과가 없습니다."
      : "아직 출근 기록이 없습니다.";
    return `<div class="dealer-empty">${emptyText}</div>`;
  }

  return list.map((item) => `
                <div class="dealer-row">
  <div class="dealer-row-main">
    <div class="dealer-row-name">${escapeHtml(item.nickname || item.email || item.uid || "Unknown")}</div>
    <div class="dealer-row-meta">${escapeHtml(item.email || "-")}</div>
  </div>

  <div class="dealer-row-status">
    <span class="dealer-status-pill ${escapeHtml(adminDisplayStatus(item))}">
      ${escapeHtml(adminDisplayStatus(item) === "blocked" ? "블락" : adminDisplayStatus(item) === "pre_shift" ? "근무 전" : getAttendanceStatusLabel(item.status || "off"))}
    </span>
  </div>

  <div class="dealer-row-center">
    <span>${item.currentSeatLabel ? `Seat ${escapeHtml(item.currentSeatLabel)}` : "-"}</span>
    <span>${escapeHtml(formatDuration(getWorkingMs(item)))}</span>
  </div>

  <div class="dealer-row-actions">
    <button
      class="dealer-mini-btn dealer-mini-btn--summary"
      type="button"
      data-admin-work-summary
      data-admin-uid="${escapeHtml(item.uid)}"
      data-admin-nickname="${escapeHtml(item.nickname || item.email || "")}"
      title="운영 로그 기준 근무 합계 수정"
    >근무 합계</button>
    <button class="dealer-mini-btn" data-admin-action="checked_out" data-admin-uid="${escapeHtml(item.uid)}" data-admin-status="${escapeHtml(item.status || "")}" ${item.status === "checked_out" ? "disabled" : ""} title="${item.status === "off" ? "출근 기록이 없어도 강제로 퇴근 처리" : "퇴근 처리"}">퇴근</button>
  </div>
</div>
              `).join("");
}

function canPartialRenderDealerAdmin() {
  if (!IX.dealerOpsMount || IX.dealerUiCollapsed) return false;
  return Boolean(
    IX.dealerOpsMount.querySelector(".dealer-admin-card .dealer-admin-list") &&
    IX.dealerOpsMount.querySelector(".dealer-admin-card [data-dealer-search]")
  );
}

function renderDealerSelfInlineHtml(myStatus) {
  const user = auth.currentUser;
  const tid = getTournamentId();
  const t = IX.currentTournament;
  const tournamentMeta = t ? { id: t.id, name: t.name, logoText: t.logoText } : null;
  const isAdmin = canShowTournamentOpsUi(
    user?.email,
    IX.currentUserProfile,
    tid,
    tournamentMeta,
    user?.uid
  );
  const me = user ? getDerivedAttendance(user) : null;
  const adminCanCheckIn = myStatus === "off" || myStatus === "checked_out";
  // 관리자는 출근 전이어도 강제로 퇴근 처리할 수 있다(이미 퇴근이면 의미 없음)
  const adminCanCheckOut = isActiveAttendanceStatus(myStatus) || (isAdmin && myStatus !== "checked_out");
  const canEditCheckIn = isAdmin && Boolean(me?.checkedInAt) && myStatus !== "off";
  const canEditCheckOut = isAdmin && Boolean(me?.checkedOutAt) && myStatus === "checked_out";

  const checkInChip = canEditCheckIn
    ? `<button
        type="button"
        class="dealer-time-chip dealer-time-chip--editable dealer-time-chip--inline"
        data-edit-check-in
        title="탭하여 출근 시각 수정"
        aria-label="출근 시각 수정"
      >
        <span class="dealer-time-chip-label">출근</span>
        <span class="dealer-time-chip-value">${escapeHtml(formatDatetimeKorean(me.checkedInAt))}</span>
      </button>`
    : me?.checkedInAt
      ? `<span class="dealer-inline-time">출근 ${escapeHtml(formatDatetimeKorean(me.checkedInAt))}</span>`
      : "";

  const checkOutChip = canEditCheckOut
    ? `<button
        type="button"
        class="dealer-time-chip dealer-time-chip--editable dealer-time-chip--inline"
        data-edit-check-out
        title="탭하여 퇴근 시각 수정"
        aria-label="퇴근 시각 수정"
      >
        <span class="dealer-time-chip-label">퇴근</span>
        <span class="dealer-time-chip-value">${escapeHtml(formatDatetimeKorean(me.checkedOutAt))}</span>
      </button>`
    : me?.checkedOutAt
      ? `<span class="dealer-inline-time">퇴근 ${escapeHtml(formatDatetimeKorean(me.checkedOutAt))}</span>`
      : "";

  const timesHtml =
    checkInChip || checkOutChip
      ? `<div class="dealer-self-times dealer-self-times--inline">${checkInChip}${checkOutChip}</div>`
      : "";

  return `
          ${timesHtml}
          <span class="dealer-status-pill ${escapeHtml(myStatus)}">${escapeHtml(getAttendanceStatusLabel(myStatus))}</span>
          <div class="dealer-action-row dealer-action-row--inline">
            <button class="dealer-action-btn primary" data-self-action="waiting" type="button" ${adminCanCheckIn ? "" : "disabled"}>내 출근</button>
            <button class="dealer-action-btn danger" data-self-action="checked_out" type="button" ${adminCanCheckOut ? "" : "disabled"}>내 퇴근</button>
            <button class="dealer-action-btn ghost" type="button" data-show-work-summary>근무 합계</button>
          </div>
        `;
}

function dealerAdminListFingerprint() {
  const list = getFilteredAdminAttendanceList();
  return list
    .map(
      (item) =>
        `${item.uid}:${adminDisplayStatus(item)}:${item.nickname || item.email || ""}:${item.currentSeatLabel || ""}:${getWorkingMs(item)}`
    )
    .join("|");
}

/** 실시간 갱신 시 검색창·필터 DOM은 유지하고 요약·목록만 갱신합니다. */
export function renderDealerOpsPartial() {
  refreshIndexDomRefs();
  if (!canPartialRenderDealerAdmin()) {
    renderDealerOps();
    return;
  }

  syncDealerAdminUiFromDom();

  const user = auth.currentUser;
  const me = user ? getDerivedAttendance(user) : null;
  const myStatus = me?.status || "off";
  const nextListFp = dealerAdminListFingerprint();
  const nextSelfFp = `${myStatus}:${me?.checkedInAt || 0}:${me?.checkedOutAt || 0}`;

  const selfInlineEl = IX.dealerOpsMount.querySelector(".dealer-self-inline");
  if (selfInlineEl && nextSelfFp !== IX._dealerSelfFp) {
    IX._dealerSelfFp = nextSelfFp;
    selfInlineEl.innerHTML = renderDealerSelfInlineHtml(myStatus);
  }

  const isAdmin = canShowTournamentOpsUi(
    user?.email,
    IX.currentUserProfile,
    getTournamentId(),
    IX.currentTournament
      ? { id: IX.currentTournament.id, name: IX.currentTournament.name, logoText: IX.currentTournament.logoText }
      : null,
    user?.uid
  );
  syncIndexOpsToolbar(isAdmin);

  const summaryEl = IX.dealerOpsMount.querySelector(".dealer-admin-summary");
  if (summaryEl) summaryEl.innerHTML = renderDealerAdminSummaryHtml(getDealerAdminCounts());

  const listEl = IX.dealerOpsMount.querySelector(".dealer-admin-list");
  if (listEl && nextListFp !== IX._dealerAdminListFp) {
    IX._dealerAdminListFp = nextListFp;
    listEl.innerHTML = renderDealerAdminListHtml();
  }
}

/** 검색·필터·정렬 변경 시 목록만 갱신해 입력 포커스를 유지합니다. */
export function updateDealerAdminList() {
  refreshIndexDomRefs();
  syncDealerAdminUiFromDom();

  const listEl = IX.dealerOpsMount?.querySelector(".dealer-admin-list");
  if (!listEl) {
    renderDealerOps();
    return;
  }
  listEl.innerHTML = renderDealerAdminListHtml();
}

/**
 * 인증 복원 전(관리자 캐시일 때만) — 접힌 "딜러 운영 현황" 머리만 미리 그린다.
 * 실제 renderDealerOps 가 곧 같은 자리를 덮어쓴다. 펼쳐진 상태면 내용 높이를 알 수 없어 그리지 않는다.
 */
export function previewDealerOpsShell() {
  refreshIndexDomRefs();
  if (!IX.dealerOpsMount || IX.dealerOpsMount.childElementCount || !IX.dealerUiCollapsed) return;
  IX.dealerOpsMount.innerHTML = `
    <section class="dealer-admin-card">
      <div class="dealer-ops-head">
        <div>
          <div class="dealer-ops-title">딜러 운영 현황</div>
        </div>
        <button class="dealer-toggle-btn" data-dealer-toggle>▲</button>
      </div>
    </section>
  `;
}

/**
 * 근무자 "내 근무 상태" 카드.
 * pending: 인증·서버 확인 전 — 이 기기에 저장된 마지막 상태를 보여 주고 버튼은 서버 확인 뒤에 켠다.
 */
/** 근무자 본인 Seat — 앉아 있으면 그 자리, 교대 대기(배치확인 후)면 갈 자리 */
function myIndexSeat(uid) {
  const u = String(uid || "").trim();
  if (!u) return null;
  const title = (eid) => {
    const id = String(eid || "").trim();
    const ev = id ? (IX.events || []).find((e) => String(e?.id || "").trim() === id) : null;
    return String(ev?.title || "").trim();
  };
  const cur = IX.dealerSeatMap?.get?.(u);
  if (cur?.seatLabel) return { label: cur.seatLabel, event: title(cur.eventId), incoming: false };
  const inc = IX.dealerIncomingSeatMap?.get?.(u);
  if (inc?.seatLabel) return { label: inc.seatLabel, event: title(inc.eventId), incoming: true };
  return null;
}

function renderDealerSelfSeatHtml(seat) {
  if (!seat?.label) return "";
  return `
    <div class="dealer-self-seat${seat.incoming ? " is-incoming" : ""}">
      <span class="dealer-self-seat__tag">${seat.incoming ? "다음 자리" : "내 자리"}</span>
      ${seat.event ? `<span class="dealer-self-seat__event">${escapeHtml(seat.event)}</span>` : ""}
      <span class="dealer-self-seat__no">SEAT ${escapeHtml(seat.label)}</span>
      ${isSeatCheckEnabled() ? `<button type="button" class="dealer-self-seat__qr" data-seat-qr-scan>QR 찍기</button>` : ""}
    </div>`;
}

function renderDealerSelfCardHtml({ statusKey = "off", checkedInAt = null, checkedOutAt = null, pending = false, seat = null, staleDay = false } = {}) {
  const key = String(statusKey || "off");
  const label = key === "pre_shift" ? "근무 전" : key === "unknown" ? "확인 중…" : getAttendanceStatusLabel(key);
  const base = key === "pre_shift" ? "waiting" : key;
  // staleDay — 어제(이전 운영일) 출근이 퇴근 없이 대기로 남아 있는 경우. 예전엔 "대기"라 출근하기가
  // 잠겨, 오늘 출근을 눌러도 근무 전으로 들어가지 못했다 (2026-12-25)
  const canCheckIn = !pending && (base === "off" || base === "checked_out" || staleDay);
  const canCheckOut = !pending && isActiveAttendanceStatus(base);
  return `
  <section class="dealer-self-card${pending ? " dealer-self-card--pending" : ""}">
    <div class="dealer-ops-head">
      <div>
        <div class="dealer-ops-title">내 근무 상태${pending && key !== "unknown" ? ` <span class="dealer-self-pending">확인 중…</span>` : ""}</div>
      </div>
      <span class="dealer-status-pill ${escapeHtml(key)}">${escapeHtml(label)}</span>
    </div>
    ${renderDealerSelfSeatHtml(seat)}
    ${pending ? "" : pushNudgeHtml(visiblePushNudgeState())}

    <div class="dealer-self-compact">
      <div class="dealer-self-times">
        <div class="dealer-time-chip">
          <span class="dealer-time-chip-label">출근</span>
          <span class="dealer-time-chip-value">${escapeHtml(formatDatetimeKorean(checkedInAt))}</span>
        </div>
        <div class="dealer-time-chip">
          <span class="dealer-time-chip-label">퇴근</span>
          <span class="dealer-time-chip-value">${escapeHtml(formatDatetimeKorean(checkedOutAt))}</span>
        </div>
      </div>

      <div class="dealer-action-row">
        <button class="dealer-action-btn primary" data-self-action="waiting" ${canCheckIn ? "" : "disabled"}>출근하기</button>
        <button class="dealer-action-btn danger" data-self-action="checked_out" ${canCheckOut ? "" : "disabled"}>퇴근하기</button>
        <button class="dealer-action-btn ghost" type="button" data-show-work-summary ${pending ? "disabled" : ""}>근무 합계</button>
      </div>
    </div>
  </section>
`;
}

/**
 * 인증 복원 전(근무자 기기) — 마지막으로 확인된 내 근무 상태를 먼저 그린다.
 * 느린 와이파이에서 인증 확인이 끝날 때까지 카드 자리가 비어 있던 문제 (2026-12-23).
 */
export function previewDealerSelfCard(uid) {
  refreshIndexDomRefs();
  if (!IX.dealerOpsMount || IX.dealerOpsMount.childElementCount) return;
  const cached = readWorkerStatusCache(uid, getTournamentId());
  IX.dealerOpsMount.innerHTML = renderDealerSelfCardHtml(
    cached ? { ...cached, statusKey: cached.status, pending: true } : { statusKey: "unknown", pending: true }
  );
}

export function renderDealerOps() {
  refreshIndexDomRefs();
  if (!IX.dealerOpsMount) {
    console.warn("renderDealerOps: dealerOpsMount not found");
    return;
  }

  // 관리자가 검색칸에 입력 중이면 칸은 두고 요약·목록만 — 칸을 새로 그리면 한글 조합이 끊겨
  // 글자가 한 자씩(자모 단위로) 들어갔다
  const focusedSearch = document.activeElement?.closest?.("[data-dealer-search], [data-dealer-filter], [data-dealer-sort]");
  if (focusedSearch && IX.dealerOpsMount.contains(focusedSearch) && canPartialRenderDealerAdmin()) {
    renderDealerOpsPartial();
    return;
  }

  syncDealerAdminUiFromDom();

  const active = document.activeElement;
  const searchFocused = Boolean(active?.closest?.("[data-dealer-search]"));
  const selStart = searchFocused ? active.selectionStart : null;
  const selEnd = searchFocused ? active.selectionEnd : null;

  const user = auth.currentUser;
  const tid = getTournamentId();
  const t = IX.currentTournament;
  const tournamentMeta = t ? { id: t.id, name: t.name, logoText: t.logoText } : null;
  const isAdmin = canShowTournamentOpsUi(
    user?.email,
    IX.currentUserProfile,
    tid,
    tournamentMeta,
    user?.uid
  );
  syncIndexOpsToolbar(isAdmin);

  const me = user ? getDerivedAttendance(user) : null;

  const myStatus = me?.status || "off";
  // 출근했지만 관리자가 아직 "근무 시작"을 누르지 않음 — 상태를 "근무 전"으로 보여준다
  const myPreShift = (myStatus === "waiting" || myStatus === "checked_in") && isPreShiftUid(user?.uid);


  let adminHtml = "";

  if (isAdmin) {
    const counts = getDealerAdminCounts();

    if (isAdmin && IX.dealerUiCollapsed) {
      IX.dealerOpsMount.innerHTML = `
    <section class="dealer-admin-card">
      <div class="dealer-ops-head">
        <div>
          <div class="dealer-ops-title">딜러 운영 현황</div>
        </div>
        <button class="dealer-toggle-btn" data-dealer-toggle>▲</button>
      </div>
    </section>
  `;
      return;
    }

    adminHtml = `
      <section class="dealer-admin-card">
        <div class="dealer-self-inline">
          ${renderDealerSelfInlineHtml(myStatus)}
        </div>
        <div class="dealer-ops-head">
  <div>
    <div class="dealer-ops-title">딜러 운영 현황</div>
  </div>

  <button class="dealer-toggle-btn" data-dealer-toggle>
  ${IX.dealerUiCollapsed ? "▼" : "▲"}
</button>
</div>

        <div class="dealer-admin-summary">
          ${renderDealerAdminSummaryHtml(counts)}
        </div>
        <div class="dealer-admin-toolbar">
  <input
    class="dealer-admin-search"
    type="text"
    placeholder="-"
    value="${escapeHtml(IX.dealerAdminUi.search)}"
    data-dealer-search
  />

  <select class="dealer-admin-filter" data-dealer-filter>
    <option value="all" ${IX.dealerAdminUi.status === "all" ? "selected" : ""}>전체</option>
    <option value="waiting" ${IX.dealerAdminUi.status === "waiting" ? "selected" : ""}>대기</option>
    <option value="pre_shift" ${IX.dealerAdminUi.status === "pre_shift" ? "selected" : ""}>근무 전</option>
    <option value="blocked" ${IX.dealerAdminUi.status === "blocked" ? "selected" : ""}>블락</option>
    <option value="assigned" ${IX.dealerAdminUi.status === "assigned" ? "selected" : ""}>배치중</option>
    <option value="checked_out" ${IX.dealerAdminUi.status === "checked_out" ? "selected" : ""}>퇴근</option>
    <option value="off" ${IX.dealerAdminUi.status === "off" ? "selected" : ""}>미출근</option>
  </select>

  <select class="dealer-admin-sort" data-dealer-sort>
    <option value="name" ${IX.dealerAdminUi.sort === "name" ? "selected" : ""}>이름순</option>
    <option value="status" ${IX.dealerAdminUi.sort === "status" ? "selected" : ""}>상태순</option>
    <option value="recent" ${IX.dealerAdminUi.sort === "recent" ? "selected" : ""}>최근 변경순</option>
  </select>
</div>

        <div class="dealer-admin-list">
          ${renderDealerAdminListHtml()}
        </div>
      </section>
    `;
  }

  let selfHtml = "";
  if (!isAdmin) {
    // 「내 자리」의 QR 찍기 버튼 — 대회에서 QR 착석 확인을 켜고 끌 때 다시 그린다
    if (tid) watchSeatCheckEnabled(tid, () => renderDealerOps());
    const synced = Boolean(IX.globalWaitingServerSynced && IX.dealerGlobalSeatsServerSynced);
    const selfKey = myPreShift ? "pre_shift" : myStatus;
    const seat = myStatus === "checked_out" || myStatus === "off" ? null : myIndexSeat(user?.uid);
    const staleDay = !seat && (myStatus === "waiting" || myStatus === "checked_in") && isStaleOperationalDayAttendance(me);
    let view = { statusKey: selfKey, checkedInAt: me?.checkedInAt, checkedOutAt: me?.checkedOutAt, pending: false, seat, staleDay };
    if (user && tid && synced) {
      // 서버 기준으로 확인된 값만 저장 — 다음에 앱을 열 때 인증 확인 전 미리 보기용
      saveWorkerStatusCache(user.uid, tid, { status: selfKey, checkedInAt: view.checkedInAt, checkedOutAt: view.checkedOutAt, seat });
    } else if (user && tid && myStatus === "off") {
      // 좌석·대기 서버 확인 전에 "출근 전"으로 보이지 않게 마지막 확인 값을 보여 준다
      const cached = readWorkerStatusCache(user.uid, tid);
      if (cached && cached.status !== "off") view = { ...cached, statusKey: cached.status, pending: true };
    }
    selfHtml = renderDealerSelfCardHtml(view);
  }

  IX.dealerOpsMount.innerHTML = `
    ${selfHtml}
    ${adminHtml}
  `;

  if (searchFocused) {
    const searchEl = IX.dealerOpsMount.querySelector("[data-dealer-search]");
    searchEl?.focus({ preventScroll: true });
    if (searchEl && selStart != null && selEnd != null) {
      try {
        searchEl.setSelectionRange(selStart, selEnd);
      } catch {
        /* type=search 등 selectionRange 미지원 입력 무시 */
      }
    }
  }

  // 빈 대회에서도 전체 렌더마다 서버 재조회(대기·좌석·출석·명단 4회 읽기)가 반복되지 않게 30초 간격 제한
  if (isAdmin && !getAdminAttendanceList().length && Date.now() - lastEmptyBootstrapAt > 30_000) {
    lastEmptyBootstrapAt = Date.now();
    void bootstrapIndexDealerOps({ force: true });
  }
}

/** 같은 프레임에서 여러 번 호출돼도 `renderDealerOps`는 한 번만 돌도록 묶습니다. */
export function scheduleRenderDealerOps() {
  if (IX.dealerOpsRenderTimer != null) return;
  IX.dealerOpsRenderTimer = requestAnimationFrame(() => {
    IX.dealerOpsRenderTimer = null;
    if (canPartialRenderDealerAdmin()) {
      renderDealerOpsPartial();
      return;
    }
    renderDealerOps();
  });
}
