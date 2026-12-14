/** 통합 배치도 오른쪽 패널 — 대기 목록 그리기·검색·타이머 — panel-ui.js 에서 분리 */
import { layoutIsMobile } from "../layout/layout-main-route-env.js";
import { GL } from "./state.js";
import { updateGlobalLayoutWaitingMeta } from "./meta-ui.js";
import {
  escapeHtml,
  fmtElapsed,
  isPersonInPostSwapGrace,
  timerClass,
  toMillis
} from "./utils.js";
import { buildSeatedIdentitySet } from "../shared/tournament-waiting-queue.js";
import { getPcWaitColEl } from "./pc-panel-split.js";
import {
  getCurrentTournamentPreShift,
  getCurrentTournamentWaiting,
  getWaitingDisplayStartMs,
  isWaitingBlocked,
  partitionWaitingForMobileDisplay,
  sortWaitingForDisplay
} from "./waiting.js";
import { getRotationConfig } from "./rotation-chain.js";
import { dealerGameChipsHtml } from "./dealer-games.js";
import {
  buildOperatorBadgeHtml,
  buildOperatorLegendHtml,
  buildWaitingPickBadgesHtml,
  getWaitingRowPickState,
  waitingRowPickClass
} from "./waiting-picks.js";
import { updateGlobalMetaToolbar } from "./toolbar.js";
import { refreshGlobalLayoutAlignButtonState } from "./canvas-viewport.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import {
  countOwnOtherSessionStaged,
  getRemoteStagedForWaiting,
  isRemoteStagedOwnOnly,
  remoteStagedFingerprint,
  remoteStagedLabel
} from "./remote-staged-seats.js";
import { capturePanelScroll, restorePanelScroll } from "./panel-scroll.js";

function waitingPanelFingerprint(waiting = []) {
  const seatedKey = [...buildSeatedIdentitySet(GL.globalSeats)].sort().join(",");
  const waitingKey = waiting
    .map((w, index) => {
      const wid = String(w.id || "").trim();
      const blocked = isWaitingBlocked(w) ? 1 : 0;
      const pickUi = waitingRowPickClass(wid);
      const grace = isPersonInPostSwapGrace(GL.globalSeats, { uid: w.uid, name: w.name }) ? 1 : 0;
      return `${index}:${wid}|${String(w.name || w.uid || "").trim()}|${blocked}|${pickUi.isSelected ? 1 : 0}|${Number(w.blockAccumulatedMs || 0)}|${Number(w.blockCheckedAt || 0)}|${grace}|${Number(w.joinedAt || w.createdAt || 0)}`;
    })
    .join(";");
  const pendingKey = [...GL.pendingSeatAssignments.keys()].sort().join(",");
  const preShiftKey = canManageGlobalLayoutOps()
    ? getCurrentTournamentPreShift().map((w) => `${String(w.id || "")}|${Number(w.preShiftAt) || 0}|${GL.preShiftSelected?.has(String(w.id || "")) ? 1 : 0}`).join(";")
    : "";
  return `S:${seatedKey}|W:${waitingKey}|PS:${preShiftKey}|M:${GL.waitingViewMode}|P:${pendingKey}|R:${remoteStagedFingerprint()}|Q:${normalizeWaitSearch(GL.waitSearchQuery)}|DD:${canDragWaitingRows() ? 1 : 0}|A:${canManageGlobalLayoutOps() ? 1 : 0}`;
}

/** 대기 검색어 정규화 — 공백 무시, 대소문자 무시 */
export function normalizeWaitSearch(q = "") {
  return String(q || "").replace(/\s+/g, "").toLowerCase();
}

function waitingMatchesSearch(w, q) {
  if (!q) return true;
  return normalizeWaitSearch(w?.name || w?.uid || "").includes(q);
}

/** 대기 행을 Seat 로 끌어다 놓기 — 마우스(정밀 포인터) 기기의 관리자 화면에서만 */
function canDragWaitingRows() {
  if (!canManageGlobalLayoutOps()) return false;
  try {
    return window.matchMedia("(hover: hover) and (pointer: fine)").matches;
  } catch {
    return false;
  }
}

/** 대기 행 "OOO 배치중" 배지 — 이름만 말줄임, "배치"는 항상 보이게 (전체 문구는 title) */
function buildRemoteStagedWaitBadgeHtml(list = []) {
  const ownOnly = isRemoteStagedOwnOnly(list);
  const names = [...new Set(list.map((i) => (i.isOwnSession ? "다른 창" : i.displayName)))];
  const html = buildOperatorBadgeHtml({
    name: ownOnly ? "다른 창" : names.join("·"),
    suffix: "배치",
    color: list[0]?.color || "",
    extraClass: ownOnly ? "wait-pick-badge--other-window" : ""
  });
  // title 은 줄이지 않은 원래 라벨로
  return html.replace(/title="[^"]*"/, `title="${escapeHtml(remoteStagedLabel(list))}"`);
}

export function renderWaiting(_waiting) {
  const waiting = getCurrentTournamentWaiting();
  updateGlobalLayoutWaitingMeta();
  if (layoutIsMobile()) return; // 휴대폰은 항상 TV 화면
  const waitCol = getPcWaitColEl();
  if (!waitCol) return;
  capturePanelScroll();

  const existingList = waitCol.querySelector(".global-list");
  const existingManual = waitCol.querySelector("#manualWaitingNameInput");
  const sortedWaiting = sortWaitingForDisplay(waiting);
  const nextFp = waitingPanelFingerprint(sortedWaiting);
  if (
    GL._waitingPanelFp != null &&
    nextFp === GL._waitingPanelFp &&
    existingList &&
    existingManual &&
    waitCol.contains(existingList)
  ) {
    updateWaitingTimersInPanel();
    restorePanelScroll();
    updateGlobalMetaToolbar();
    return;
  }
  GL._waitingPanelFp = nextFp;

  const pendingWaitingIds = new Set(
    [...GL.pendingSeatAssignments.values()].map((p) => String(p.waiting?.id || "").trim()).filter(Boolean)
  );

  const isAdminViewForWaiting = canManageGlobalLayoutOps();
  const canDragRows = canDragWaitingRows();
  const buildWaitRowHtml = (w) => {
    const wid = String(w.id || "");
    const pickUi = waitingRowPickClass(wid);
    const selected = pickUi.isSelected;
    const blocked = isWaitingBlocked(w);
    const isStagedForSeat = pendingWaitingIds.has(wid);
    const remoteStagedWait = isStagedForSeat ? [] : getRemoteStagedForWaiting(wid, isAdminViewForWaiting);
    const startMs = getWaitingDisplayStartMs(w);
    const elapsed = Date.now() - startMs;
    const tClass = timerClass(elapsed);
    const blockCheck = canManageGlobalLayoutOps()
      ? `<label class="wait-check-slot" title="체크 시 배치 블락 + 체크 시각 기준 타이머">
          <input type="checkbox" class="wait-block-check" data-block-wid="${escapeHtml(wid)}" ${blocked ? "checked" : ""} />
        </label>`
      : "";
    const blockBadge = blocked ? `<span class="wait-block-badge">BLOCK</span>` : "";
    const joinedAtMs =
      toMillis(
        w.joinedAt ||
          w.createdAt ||
          w.joinedAtServer ||
          w.addedAt ||
          w.carryStartedAt ||
          0
      ) || 0;
    const blockAccumulatedMs = Number(w.blockAccumulatedMs || 0) || 0;
    const blockCheckedAtMs = Number(w.blockCheckedAt || 0) || 0;
    // 근무자가 직접 출근해 들어온 대기(계정 uid 있음)는 삭제 버튼 없음 — 운영자가 손으로 넣은 이름만 삭제
    const isSelfCheckIn = Boolean(String(w.uid || "").trim());
    const deleteBtn = canManageGlobalLayoutOps() && !isSelfCheckIn
      ? `<button class="pill-inline danger" type="button" data-delete-wid="${escapeHtml(wid)}">삭제</button>`
      : "";
    return `
    <div
      class="seat-manage-row wait-panel-row gl-panel-list-row ${selected ? "selected" : ""} ${blocked ? "is-blocked" : ""} ${isStagedForSeat ? "is-staged-for-seat" : ""} ${remoteStagedWait.length ? "is-remote-staged-for-seat" : ""} ${isRemoteStagedOwnOnly(remoteStagedWait) ? "is-remote-own" : ""} ${pickUi.classes}"
      style="--wait-pick-color:${escapeHtml(pickUi.pickColor)}"
      ${canDragRows && !blocked ? `draggable="true" title="Seat로 끌어다 놓으면 임시 배치"` : ""}
      data-wid="${escapeHtml(wid)}"
      data-wait-join-ms="${joinedAtMs}"
      data-block-accum-ms="${blockAccumulatedMs}"
      data-block-checked-at-ms="${blockCheckedAtMs}"
    >
      <div class="seat-manage-main seat-manage-main--oneline">
        <div class="seat-manage-namewrap seat-manage-namewrap--with-num">
          ${blockCheck}
          <div class="seat-manage-namecol">
            <span class="seat-manage-name">${escapeHtml(w.name || w.uid || "-")}</span>
            ${dealerGameChipsHtml(w)}
            ${buildWaitingPickBadgesHtml(wid)}
            ${remoteStagedWait.length ? `<span class="wait-pick-badges">${buildRemoteStagedWaitBadgeHtml(remoteStagedWait)}</span>` : ""}
            ${blockBadge}
          </div>
        </div>
        <div class="seat-inline-actions">
          ${deleteBtn}
          ${isAdminViewForWaiting && isSelfCheckIn ? `<button class="pill-inline wait-call-btn" type="button" data-call-wid="${escapeHtml(wid)}" data-call-uid="${escapeHtml(String(w.uid || "").trim())}" data-call-name="${escapeHtml(String(w.name || "").trim())}" title="딜러에게 호출 알림 보내기">호출</button>` : ""}
          ${canManageGlobalLayoutOps() ? `<span class="time-chip ${tClass}" data-wait-start="${startMs}" data-wait-id="${escapeHtml(wid)}">${fmtElapsed(elapsed)}</span>` : ""}
        </div>
      </div>
    </div>
  `;
  };

  const { normal: normalWaitingRaw, blocked: blockedWaiting } = partitionWaitingForMobileDisplay(sortedWaiting);
  // 스왑으로 밀려났지만 아직 "현재" 칸에 계속 보이는 전환 구간인 사람 — admin이 실수로
  // 다시 배치하지 않도록, 그 구간이 끝나 실제로 대기 상태가 될 때까지 목록에서 숨긴다.
  const normalWaiting = normalWaitingRaw.filter(
    (w) => !isPersonInPostSwapGrace(GL.globalSeats, { uid: w.uid, name: w.name })
  );
  // "근무 전" 탭 — 관리자만 (pre-shift.js)
  const canPreShift = canManageGlobalLayoutOps();
  const preShiftList = canPreShift ? getCurrentTournamentPreShift() : [];
  if (GL.waitingViewMode === "preshift" && !canPreShift) GL.waitingViewMode = "wait";
  if (GL.waitingViewMode !== "block" && GL.waitingViewMode !== "preshift") GL.waitingViewMode = "wait";
  if (!(GL.preShiftSelected instanceof Set)) GL.preShiftSelected = new Set();
  const preShiftIds = new Set(preShiftList.map((w) => String(w.id || "")));
  for (const id of [...GL.preShiftSelected]) if (!preShiftIds.has(id)) GL.preShiftSelected.delete(id);
  const isPreShiftView = GL.waitingViewMode === "preshift";
  const activeGroupAll = GL.waitingViewMode === "block" ? blockedWaiting : isPreShiftView ? preShiftList : normalWaiting;
  const searchQ = normalizeWaitSearch(GL.waitSearchQuery);
  const activeGroup = searchQ ? activeGroupAll.filter((w) => waitingMatchesSearch(w, searchQ)) : activeGroupAll;
  const buildPreShiftRowHtml = (w) => {
    const wid = String(w.id || "");
    const since = Number(w.preShiftAt) || 0;
    return `
    <div class="seat-manage-row wait-panel-row gl-panel-list-row is-preshift" data-preshift-wid="${escapeHtml(wid)}">
      <div class="seat-manage-main seat-manage-main--oneline">
        <label class="seat-manage-namewrap preshift-namewrap">
          <input type="checkbox" class="preshift-check" data-preshift-check="${escapeHtml(wid)}" ${GL.preShiftSelected.has(wid) ? "checked" : ""} />
          <span class="seat-manage-name">${escapeHtml(w.name || w.uid || "-")}</span>
        </label>
        <div class="seat-inline-actions">
          ${since ? `<span class="time-chip" title="근무 전으로 뺀 뒤 지난 시간">${fmtElapsed(Date.now() - since)}</span>` : ""}
          <button class="pill-inline primary" type="button" data-preshift-start="${escapeHtml(wid)}" title="대기 맨 뒤로 들어갑니다">근무 시작</button>
        </div>
      </div>
    </div>`;
  };
  const waitingRows = activeGroup.map(isPreShiftView ? buildPreShiftRowHtml : buildWaitRowHtml).join("");
  const pendingCount = GL.pendingSeatAssignments.size;
  // 배치확인/즉시확인은 탭이 아니라 "실행" 버튼 — 대기/BLOCK 탭 줄에서 떼어 목록 아래에 고정하고,
  // 임시 배치가 있을 때만 보여준다 (비활성 상태로 탭처럼 보여 헷갈리던 문제).
  // 같은 계정의 다른 창/기기에 남은 임시 배치·선택 — 한 번에 정리하는 줄 (있을 때만)
  const ownOtherCount = countOwnOtherSessionStaged(isAdminViewForWaiting);
  const ownOtherPickRows = isAdminViewForWaiting
    ? activeGroupAll.filter((w) => getWaitingRowPickState(String(w.id || "")).otherWindowPick).length
    : 0;
  const ownOtherBarHtml = ownOtherCount || ownOtherPickRows
    ? `<div class="wait-own-other-bar">
        <span class="wait-own-other-bar__text">내 다른 창 ${ownOtherCount ? `임시 배치 ${ownOtherCount}건` : "선택 1건"}</span>
        <button id="clearOwnOtherStagedBtn" class="pill-inline" type="button" title="같은 계정으로 열린 다른 창/기기의 임시 배치와 선택을 지웁니다">정리</button>
      </div>`
    : "";
  const confirmButtonsHtml = canManageGlobalLayoutOps() && pendingCount
    ? `<div class="wait-action-bar__buttons">
        <button id="waitConfirmAssignBtn" class="pill-inline primary" type="button">배치확인 (${pendingCount})</button>
        <button id="waitConfirmAssignNowBtn" class="pill-inline warn" type="button">즉시확인 (${pendingCount})</button>
      </div>`
    : "";
  const preShiftSelCount = GL.preShiftSelected.size;
  const preShiftBarHtml = isPreShiftView && preShiftList.length
    ? `<div class="wait-action-bar__buttons">
        <button id="preShiftStartSelectedBtn" class="pill-inline primary" type="button" ${preShiftSelCount ? "" : "disabled"}>선택 근무 시작${preShiftSelCount ? ` (${preShiftSelCount})` : ""}</button>
        <button id="preShiftStartAllBtn" class="pill-inline" type="button">모두 근무 시작 (${preShiftList.length})</button>
      </div>`
    : "";
  const waitActionBarHtml = ownOtherBarHtml || confirmButtonsHtml || preShiftBarHtml
    ? `<div class="wait-action-bar">${ownOtherBarHtml}${isPreShiftView ? preShiftBarHtml : confirmButtonsHtml}</div>`
    : `<div class="wait-action-bar is-empty" aria-hidden="true"></div>`;
  const waitTabRowHtml = `
    <div class="wait-tab-row">
      <button id="waitTabNormalBtn" class="pill-inline ${GL.waitingViewMode === "wait" ? "active" : ""}" type="button">근무 시작</button>
      <button id="waitTabBlockBtn" class="pill-inline ${GL.waitingViewMode === "block" ? "active" : ""}" type="button">BLOCK</button>
      ${canPreShift ? `<button id="waitTabPreShiftBtn" class="pill-inline ${isPreShiftView ? "active" : ""}" type="button" title="출근했지만 아직 근무 시작 전인 사람 — 근무 시작을 누르면 대기에 들어갑니다">근무 전${preShiftList.length ? ` ${preShiftList.length}` : ""}</button>` : ""}
    </div>
  `;

  const emptyMessage = searchQ && activeGroupAll.length
    ? `"${escapeHtml(String(GL.waitSearchQuery || "").trim())}" 검색 결과가 없습니다.`
    : GL.waitingViewMode === "block"
      ? "BLOCK된 인원이 없습니다."
      : isPreShiftView
        ? "근무 전 인원이 없습니다. 딜러가 출근하면 여기에 들어옵니다."
        : "현재 대기자가 없습니다.";
  // 첫 대기 데이터가 오기 전엔 "대기자가 없습니다"를 띄우지 않는다 (잠깐 보였다가 사라지는 깜빡임 방지)
  const listHtml = waitingRows || (GL.globalWaitingSnapshotSeen || (GL.globalWaiting || []).length
    ? `<div class="empty-panel">${emptyMessage}</div>`
    : "");
  if (existingList && existingManual) {
    existingList.innerHTML = listHtml;
    const legend = waitCol.querySelector(".gl-operator-legend");
    const nextLegend = buildOperatorLegendHtml();
    if (legend && nextLegend) legend.outerHTML = nextLegend;
    else if (!legend && nextLegend) existingList.insertAdjacentHTML("beforebegin", nextLegend);
    const existingTabRow = waitCol.querySelector(".wait-tab-row");
    if (existingTabRow) existingTabRow.outerHTML = waitTabRowHtml.trim();
    else existingList.insertAdjacentHTML("beforebegin", waitTabRowHtml);
    const existingActionBar = waitCol.querySelector(".wait-action-bar");
    if (existingActionBar) existingActionBar.outerHTML = waitActionBarHtml.trim();
    else waitCol.insertAdjacentHTML("beforeend", waitActionBarHtml);
    restorePanelScroll();
    updateGlobalMetaToolbar();
    refreshGlobalLayoutAlignButtonState();
    return;
  }

  waitCol.innerHTML = `
    <div class="global-form single admin-only gl-manual-wait-form ${canManageGlobalLayoutOps() ? "" : "hidden"}">
      <input id="manualWaitingNameInput" placeholder="-" autocomplete="off" />
      <button id="addManualWaitingBtn" class="pill-inline full" type="button">+ 대기</button>
    </div>
    ${buildOperatorLegendHtml()}
    <div class="wait-search-row">
      <input id="waitSearchInput" type="search" placeholder="대기자 검색" autocomplete="off" enterkeyhint="search" value="${escapeHtml(String(GL.waitSearchQuery || ""))}" />
      ${canManageGlobalLayoutOps()
        ? `<div class="wait-tools ${GL.waitToolsOpen ? "is-more-open" : ""}">
             <div class="wait-tools__main">
               <button id="openRotationSuggestBtn" class="pill-inline wait-tool-btn" type="button" title="빈 Seat·오래 앉은 Seat 에 오래 기다린 대기자 짝짓기 (단축키 R)">교대 추천</button>
               <button id="openWorkSummaryBtn" class="pill-inline wait-tool-btn" type="button" title="오늘 사람별 근무 시간·배치 횟수 · 엑셀 내보내기 (단축키 W)">근무 요약</button>
               <button id="waitToolsMoreBtn" class="pill-inline wait-tool-btn wait-tools__more ${getRotationConfig().enabled ? "has-on" : ""}" type="button" aria-expanded="${GL.waitToolsOpen ? "true" : "false"}" title="게임 · 기록 · 로테이션 · TV">${GL.waitToolsOpen ? "접기" : "더보기"}</button>
             </div>
             <div class="wait-tools__extra">
               <button id="openDealerGamesBtn" class="pill-inline wait-tool-btn" type="button" title="카드별 게임 · 딜러별 가능 게임 태그 (단축키 G)">게임</button>
               <button id="openOpsAuditBtn" class="pill-inline wait-tool-btn" type="button" title="누가 · 언제 · 무엇을 바꿨는지 (최근 30일)">기록</button>
               <button id="openRotationSettingsBtn" class="pill-inline wait-tool-btn ${getRotationConfig().enabled ? "is-on" : ""}" type="button" title="밀어내기 교대(로테이션 체인) 설정">로테이션${getRotationConfig().enabled ? " ON" : ""}</button>
               <button id="openTvModeBtn" class="pill-inline wait-tool-btn" type="button" title="대기실 모니터용 전체 화면 (주소 끝에 ?tv=1 을 붙여 바로 열 수도 있음)">TV</button>
             </div>
           </div>`
        : ""}
    </div>
    ${waitTabRowHtml}
    <div class="global-pc-ops-scroll" data-pc-scroll="wait">
      <div class="global-list">
        ${listHtml}
      </div>
    </div>
    ${waitActionBarHtml}
  `;
  restorePanelScroll();
  updateGlobalMetaToolbar();
  refreshGlobalLayoutAlignButtonState();
}

export function updateWaitingTimersInPanel() {
  const waitCol = getPcWaitColEl();
  if (!waitCol) return;
  const now = Date.now();
  waitCol.querySelectorAll(".time-chip[data-wait-start]").forEach((chip) => {
    const start = Number(chip.getAttribute("data-wait-start") || "0");
    const elapsed = start > 0 ? Math.max(0, now - start) : 0;
    chip.textContent = fmtElapsed(elapsed);
    const cls = timerClass(elapsed);
    chip.classList.remove("t-green", "t-yellow", "t-orange", "t-red");
    chip.classList.add(cls);
  });

  // 스왑 전환 구간(2분)이 끝나 "대기"에 새로 나타나야 하는 사람이 있으면 즉시 다시 그린다 —
  // 그렇지 않으면 다른 데이터 변경이 있을 때까지 캐시된 목록에 계속 안 보이게 된다.
  if (GL.waitingViewMode !== "block") {
    const waiting = getCurrentTournamentWaiting();
    const shownIds = new Set(
      [...waitCol.querySelectorAll("[data-wid]")].map((el) => String(el.getAttribute("data-wid") || "").trim())
    );
    const shouldReveal = waiting.some((w) => {
      if (isWaitingBlocked(w)) return false;
      const wid = String(w.id || "").trim();
      if (shownIds.has(wid)) return false;
      return !isPersonInPostSwapGrace(GL.globalSeats, { uid: w.uid, name: w.name });
    });
    if (shouldReveal) {
      GL._waitingPanelFp = null;
      renderWaiting(waiting);
    }
  }
}
