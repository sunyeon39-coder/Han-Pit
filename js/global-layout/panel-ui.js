import { auth } from "../firebase.js";
import { isSeatAssignedToCurrentUser } from "../layout/layout-main-identity.js";
import { layoutIsMobile } from "../layout/layout-main-route-env.js";
import { GL } from "./state.js";
import { updateGlobalLayoutMetaCounts, updateGlobalLayoutWaitingMeta } from "./meta-ui.js";
import {
  escapeHtml,
  isEmptyPerson,
  seatCanvasDigitsOnly,
  getGlobalSeatRowKey,
  compareSeatsByCanvasLabel,
  compareGlobalSeatsBySeatedTimeOldest,
  getGlobalSeatSeatedAtMs,
  toMillis,
  fmtElapsed,
  timerClass,
  getSeatPosition,
  getSeatById,
  isPersonInPostSwapGrace,
  resolveSeatSwapDisplay
} from "./utils.js";
import { buildSeatedIdentitySet } from "../shared/tournament-waiting-queue.js";
import {
  getPcSeatColEl,
  getPcSeatScrollEl,
  getPcWaitColEl,
  getPcWaitScrollEl
} from "./pc-panel-split.js";
import {
  getWaitingDisplayStartMs,
  isWaitingBlocked,
  sortWaitingForDisplay,
  resolveSelectedWaitingForAssign,
  getCurrentTournamentWaiting,
  getCurrentTournamentPreShift,
  partitionWaitingForMobileDisplay
} from "./waiting.js";
import { chainPreviewLabelForSeat, listChainPreviews, getRotationConfig } from "./rotation-chain.js";
import { renderChainGroups } from "./chain-groups.js";
import { renderGameView } from "./game-view.js";
import {
  dealerGameChipsHtml,
  dealerGamesSeatFingerprint,
  seatGameBadgeHtml,
  seatGameRowChipHtml,
  seatGameState,
  updateGameMismatchAlert
} from "./dealer-games.js";
import { renderSeatPlaceGrid } from "./seat-place-grid.js";
import {
  buildOperatorLegendHtml,
  buildWaitingPickBadgesHtml,
  buildOperatorBadgeHtml,
  waitingRowPickClass,
  getWaitingRowPickState
} from "./waiting-picks.js";
import { updateGlobalMetaToolbar } from "./toolbar.js";
import {
  applyGlobalLayoutCanvasTransform,
  wireGlobalLayoutCanvasViewport,
  refreshGlobalLayoutAlignButtonState
} from "./canvas-viewport.js";
import { wireSeatAddEventPicker, getSeatAddEventsCache } from "./seat-add-event-picker.js";
import { readPersistedSeatAddForm } from "./seat-add-form-persist.js";
import { getEventCardIdFromRecord } from "../shared/tournament-event-instance.js";
import { resolveSeatEventBox } from "./utils.js";
import { buildEventBoxPaletteMap, getEventBoxPaletteClass } from "./event-box-palette.js";
import { syncSeatBoxesInContainer } from "../shared/sync-seat-box-dom.js";
import { canManageGlobalLayoutOps, canViewGlobalLayoutSeatHistory } from "./ops-access.js";
import { seatAlertClass } from "../shared/seat-alert.js";
import {
  getRemoteStagedForSeat,
  getRemoteStagedForWaiting,
  remoteStagedFingerprint,
  remoteStagedLabel,
  isRemoteStagedOwnOnly,
  countOwnOtherSessionStaged
} from "./remote-staged-seats.js";

function buildGlobalSeatsByIdMap() {
  const map = new Map();
  for (const seat of GL.globalSeats || []) {
    const sid = String(seat?.seatId || "").trim();
    if (sid) map.set(sid, seat);
  }
  return map;
}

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

function rotationConfigFingerprint() {
  const c = getRotationConfig();
  return `${c.enabled ? 1 : 0}:${Object.entries(c.chains || {})
    .map(([id, ch]) => `${id}=${ch?.enabled === false ? 0 : 1}/${(ch?.seatIds || []).join(",")}`)
    .join(";")}`;
}

export function invalidateWaitingPanelFingerprint() {
  GL._waitingPanelFp = null;
}

function seatPanelFingerprint(seats = []) {
  const sel = String(GL.selectedWaitingId || "").trim();
  const pendingKey = [...GL.pendingSeatAssignments.keys()].sort().join(",");
  return `${sel}|${GL.seatSortMode}|P:${pendingKey}|R:${remoteStagedFingerprint()}|G:${dealerGamesSeatFingerprint()}|${seats
    .map((s) => {
      const sid = String(s.seatId || "").trim();
      const occupied = !isEmptyPerson(String(s.person || "").trim());
      const selected = GL.selectedSeatIds.has(getGlobalSeatRowKey(s)) ? 1 : 0;
      // 스왑(incomingPerson)만 새로 생기는 변화는 person/status가 그대로라 이 필드들
      // 만으로는 안 잡힌다 — 캔버스 fingerprint와 같은 이유로 여기도 포함시킨다.
      return `${sid}|${String(s.person || "").trim()}|${occupied ? 1 : 0}|${selected}|${String(s.label ?? s.no ?? "")}|${String(s.incomingPerson || "").trim()}|${Number(s.incomingAt || 0) || 0}|${s.instantConfirm === true ? 1 : 0}|${Number(s.rotationChain?.plannedAt || 0) || 0}|${Number(s.seatedAt || 0) || 0}|${String(s.personUid || "")}|${String(s.incomingPersonUid || "")}|${String(s.currentEventId || s.mappedEventId || "")}|${String(s.boxId || "")}|${String(s.alertKind || "")}|${s.alertActive === true ? 1 : 0}`;
    })
    .join(";")}|RC:${rotationConfigFingerprint()}`;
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

/** 밀어내기 교대 미리보기 — 한 번 그릴 때(같은 마이크로태스크) 한 번만 계산 */
let chainPreviewMemo = null;
function chainPreviewsForRender() {
  if (!chainPreviewMemo) {
    chainPreviewMemo = canManageGlobalLayoutOps() ? listChainPreviews() : [];
    queueMicrotask(() => {
      chainPreviewMemo = null;
    });
  }
  return chainPreviewMemo;
}

function chainPreviewHtml(seatId, tag = "div") {
  const p = chainPreviewLabelForSeat(seatId, chainPreviewsForRender());
  if (!p) return "";
  return `<${tag} class="seat-chain-stage ${p.kind === "planned" ? "is-planned" : ""}" title="밀어내기 교대 ${p.kind === "planned" ? "확정 대기" : "임시 배치"}">${escapeHtml(p.text)}</${tag}>`;
}

function buildGlobalSeatBoxState(s, idx, paletteMap) {
  const seatId = String(s.seatId || "").trim();
  const pending = GL.pendingSeatAssignments.get(seatId) || null;
  const isAdminView = canManageGlobalLayoutOps();
  // 다른 관리자가 "배치확인" 전에 이 seat 에 넣어둔 사람 (내 임시 배치가 있으면 내 것이 우선).
  // 실제 좌석은 아직 안 바뀌었으므로 앉아 있는 사람·교대 표시는 그대로 두고 라벨만 붙인다.
  const remoteStaged = pending ? [] : getRemoteStagedForSeat(seatId, isAdminView);
  const remote = remoteStaged[0] || null;
  const occupied = !isEmptyPerson(String(s.person || "").trim());
  const swapDisplay = occupied && !pending
    ? resolveSeatSwapDisplay(s, Date.now(), { isAdminView })
    : null;
  const name = pending
    ? String(pending.waiting?.name || "").trim() || "-"
    : swapDisplay
      ? swapDisplay.name || "-"
      : remote && !occupied
        ? remote.name || "-"
        : "-";
  const remoteLabel = remote ? remoteStagedLabel(remoteStaged, { withName: occupied }) : "";
  const isSelf = occupied && isSeatAssignedToCurrentUser(s, auth.currentUser, GL.userProfile);
  const personClass = [occupied || pending || remote ? "seat-person" : "seat-person is-empty", isSelf ? "is-self" : ""]
    .filter(Boolean)
    .join(" ");
  const selectedClass = GL.selectedSeatIds.has(seatId) ? "selected" : "";
  const x = Number.isFinite(Number(s.x)) ? Number(s.x) : getSeatPosition(idx).x;
  const y = Number.isFinite(Number(s.y)) ? Number(s.y) : getSeatPosition(idx).y;
  // 색 기준 시각은 오른쪽 Seat 목록과 같이 "지금 보여주는 사람" 기준(swapDisplay.timeBasisMs) —
  // 교대 확정 시점엔 서버가 seatedAt 을 바꾸기 전(최대 ~1분)까지 이전 딜러 착석 시간으로
  // 칠해져 목록(초록)과 캔버스(주황)가 어긋났다.
  const seatedAtMs = occupied ? swapDisplay?.timeBasisMs || toMillis(s.seatedAt || 0) : 0;
  const elapsedMs = occupied ? (seatedAtMs > 0 ? Date.now() - seatedAtMs : 0) : 0;
  const timerCls = occupied ? timerClass(elapsedMs) : "";
  const isBlinkOn = swapDisplay?.highlight === true;
  const paletteClass = getEventBoxPaletteClass(s, paletteMap);
  const alertClass = seatAlertClass(s, isAdminView);
  const gameState = seatGameState(s);
  const seatBoxClass = [
    "seat-box",
    paletteClass,
    occupied ? "is-occupied" : "",
    timerCls,
    selectedClass,
    alertClass,
    pending ? "is-pending-assign" : "",
    remote ? "is-remote-pending-assign" : "",
    remote && isRemoteStagedOwnOnly(remoteStaged) ? "is-remote-own" : "",
    isBlinkOn ? "is-confirm-blink" : "",
    gameState ? "has-game" : "",
    gameState?.mismatch ? "is-game-mismatch" : ""
  ]
    .filter(Boolean)
    .join(" ");
  const canvasLabel = String(s.label ?? s.no ?? "").trim() || "—";
  const showHistoryBtn = canViewGlobalLayoutSeatHistory();
  const historyBtnHtml = showHistoryBtn
    ? `<button type="button" class="seat-history-btn" data-seat-history="${escapeHtml(seatId)}" aria-label="배치 이력 보기" title="배치 이력">
          <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true" focusable="false">
            <path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z"/>
          </svg>
        </button>`
    : "";
  return {
    seatId,
    idAttr: "data-seat-id",
    className: seatBoxClass,
    x,
    y,
    innerHtml: `
        ${historyBtnHtml}
        ${seatGameBadgeHtml(gameState)}
        <div class="seat-title" aria-label="SEAT ${escapeHtml(canvasLabel)}">${escapeHtml(canvasLabel)}</div>
        <div class="${personClass}">${escapeHtml(name)}</div>
        ${remote ? `<div class="seat-remote-stage" style="--op-color:${escapeHtml(remote.color)}">${escapeHtml(remoteLabel)}</div>` : ""}
        ${remote ? "" : chainPreviewHtml(seatId)}
      `
  };
}

function syncGlobalLayoutPcCanvas(seats) {
  const inner = GL.app?.querySelector(".canvas-inner");
  if (!inner) return false;
  const paletteMap = buildEventBoxPaletteMap(seats);
  const result = syncSeatBoxesInContainer(inner, seats, {
    getSeatId: (box) => box.getAttribute("data-seat-id"),
    buildBoxState: (s, idx) => buildGlobalSeatBoxState(s, idx, paletteMap)
  });
  if (result.rebuilt) return false;
  updateCanvasSeatTimerClasses();
  refreshGlobalLayoutAlignButtonState();
  return true;
}

export function updateCanvasSeatTimerClasses() {
  if (!GL.app) return;
  const root = GL.app.querySelector(".pc-canvas");
  if (!root) return;
  const now = Date.now();
  const isAdminView = canManageGlobalLayoutOps();
  const seatById = buildGlobalSeatsByIdMap();
  root.querySelectorAll(".seat-box[data-seat-id]").forEach((box) => {
    const id = String(box.getAttribute("data-seat-id") || "").trim();
    const s = seatById.get(id);
    if (!s || isEmptyPerson(String(s.person || "").trim())) {
      box.classList.remove("t-green", "t-yellow", "t-orange", "t-red");
      return;
    }
    const swapDisplay = GL.pendingSeatAssignments.get(id)
      ? null
      : resolveSeatSwapDisplay(s, now, { isAdminView });
    // 오른쪽 Seat 목록 타이머와 같은 기준 — 교대 확정 순간 목록과 동시에 색이 바뀌게
    const seatedAtMs = swapDisplay?.timeBasisMs || toMillis(s.seatedAt || 0);
    const elapsed = seatedAtMs > 0 ? now - seatedAtMs : 0;
    const cls = timerClass(elapsed);
    if (!box.classList.contains(cls)) {
      box.classList.remove("t-green", "t-yellow", "t-orange", "t-red");
      box.classList.add(cls);
    }
    if (swapDisplay) {
      box.classList.toggle("is-confirm-blink", swapDisplay.highlight);
      const personEl = box.querySelector(".seat-person");
      if (personEl) personEl.textContent = swapDisplay.name || "-";
    }
  });
}

export function setPanelOpen(nextOpen) {
  GL.panelOpen = !!nextOpen;
  GL.pcPanel?.classList.toggle("open", GL.panelOpen);
  GL.app?.classList.toggle("with-panel", GL.panelOpen);
}

export function capturePanelScroll() {
  if (layoutIsMobile()) return;
  const waitScroll = getPcWaitScrollEl();
  const seatScroll = getPcSeatScrollEl();
  if (waitScroll) GL.waitListScrollTop = waitScroll.scrollTop;
  if (seatScroll) GL.seatListScrollTop = seatScroll.scrollTop;
}

export function restorePanelScroll() {
  if (layoutIsMobile()) return;
  const waitTop = Number(GL.waitListScrollTop) || 0;
  const seatTop = Number(GL.seatListScrollTop) || 0;
  const apply = () => {
    const waitScroll = getPcWaitScrollEl();
    const seatScroll = getPcSeatScrollEl();
    if (waitScroll) waitScroll.scrollTop = waitTop;
    if (seatScroll) seatScroll.scrollTop = seatTop;
  };
  apply();
  requestAnimationFrame(apply);
}

/** PC 우측 패널: 대기·Seat 동시 갱신 */
export function refreshGlobalLayoutPcOpsPanel() {
  if (layoutIsMobile()) return;
  renderWaiting(getCurrentTournamentWaiting());
  renderSeatPanel();
}

export function isTypingInPanel() {
  const el = document.activeElement;
  if (!el) return false;
  if (!(el instanceof HTMLElement)) return false;
  const modal = document.getElementById("globalSeatEditModal");
  if (modal?.classList.contains("global-seat-edit-modal--open") && modal.contains(el)) {
    return true;
  }
  const seatAddList = document.getElementById("seatAddEventList");
  if (seatAddList && !seatAddList.hidden) return true;
  if (document.getElementById("seatAddEventPick")?.contains(el)) return true;
  if (!GL.panelContent?.contains(el)) return false;
  const tag = String(el.tagName || "").toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  if (el.isContentEditable) return true;
  return false;
}

export { getSeatById };

function formatSeatPanelEventBoxMeta(seat = {}) {
  const { eventId, boxId } = resolveSeatEventBox(seat);
  if (!eventId && !boxId) return "";
  const card = getEventCardIdFromRecord({ id: eventId }) || eventId;
  return `카드 ${card} · Box ${boxId}`;
}

export function getDefaultEventBoxForNewSeat() {
  if (GL.urlEventId && GL.urlBoxId) return { eventId: GL.urlEventId, boxId: GL.urlBoxId };

  const se = String(sessionStorage.getItem("eventId") || "").trim();
  const sb = String(sessionStorage.getItem("boxId") || "").trim();
  if (se && sb) return { eventId: se, boxId: sb };

  const persisted = readPersistedSeatAddForm();
  if (persisted?.eventId && persisted?.boxId) {
    return { eventId: persisted.eventId, boxId: persisted.boxId };
  }

  const cachedEvents = getSeatAddEventsCache();
  if (cachedEvents.length) {
    const ev = cachedEvents[0];
    const eventId = String(ev.id || "").trim();
    const boxId = String(ev.boxId || "").trim();
    if (eventId && boxId) return { eventId, boxId };
  }

  const counts = new Map();
  GL.globalSeats.forEach((s) => {
    const e = String(s.currentEventId || s.mappedEventId || "").trim();
    const b = String(s.boxId || "").trim();
    if (!e || !b) return;
    const k = `${e}\t${b}`;
    counts.set(k, (counts.get(k) || 0) + 1);
  });
  let bestKey = "";
  let best = 0;
  counts.forEach((n, k) => {
    if (n > best) {
      best = n;
      bestKey = k;
    }
  });
  if (bestKey) {
    const [e, b] = bestKey.split("\t");
    return { eventId: e, boxId: b };
  }
  return { eventId: "", boxId: "" };
}

function canvasViewportHint() {
  return canManageGlobalLayoutOps()
    ? "빈 영역을 드래그하면 화면을 이동합니다. 상단 버튼으로 확대·축소. Seat 위에서 옮기려면 Shift를 누른 채 드래그하세요."
    : "";
}

export function renderSeats(seats = []) {
  if (!GL.app) return;
  // 그리기가 끝난 직후(같은 틱) 체인 묶음 테두리도 Seat 위치에 맞춰 다시 그린다
  queueMicrotask(renderChainGroups);
  // Seat 배치 칸도 Seat 위치가 바뀔 때마다 다시 계산(켜져 있을 때만 그려짐)
  queueMicrotask(renderSeatPlaceGrid);
  // Seat 칸 머리의 "게임 불일치 N석"
  queueMicrotask(updateGameMismatchAlert);
  // 게임별 보기 칩 · 집중 표시
  queueMicrotask(renderGameView);
  updateGlobalLayoutMetaCounts(seats);
  // 휴대폰(접힌 화면)은 항상 TV 화면 — 그 아래에는 아무것도 그리지 않는다
  if (layoutIsMobile()) {
    GL.app.innerHTML = "";
    return;
  }
  if (!seats.length) {
    GL.app.innerHTML = `
      <div class="layout-canvas-viewport" title="${escapeHtml(canvasViewportHint())}">
        <div class="canvas pc-canvas">
          <div class="canvas-inner">
            ${GL.globalSeatsSnapshotSeen ? `<div class="empty-panel" style="position:absolute;left:24px;top:24px;width:260px;">
              아직 생성된 전역 좌석이 없습니다.
            </div>` : ""}
          </div>
        </div>
      </div>
    `;
    GL.seatCountEl.textContent = "SEAT: 0";
    if (GL.assignedCountEl) GL.assignedCountEl.textContent = "ASSIGNED: 0";
    const vp = GL.app.querySelector(".layout-canvas-viewport");
    const cv = GL.app.querySelector(".pc-canvas");
    if (vp && cv) {
      wireGlobalLayoutCanvasViewport(vp, cv);
      applyGlobalLayoutCanvasTransform(cv);
    }
    refreshGlobalLayoutAlignButtonState();
    return;
  }

  if (syncGlobalLayoutPcCanvas(seats)) {
    const vp = GL.app.querySelector(".layout-canvas-viewport");
    const cv = GL.app.querySelector(".pc-canvas");
    if (vp && cv) applyGlobalLayoutCanvasTransform(cv);
    return;
  }

  const sorted = [...seats].sort((a, b) => (a.order || 0) - (b.order || 0));
  const paletteMap = buildEventBoxPaletteMap(sorted);
  const seatHtml = sorted.map((s, idx) => {
    const st = buildGlobalSeatBoxState(s, idx, paletteMap);
    return `
      <div class="${st.className}" data-seat-id="${escapeHtml(st.seatId)}" style="left:${st.x}px;top:${st.y}px;">
        ${st.innerHtml}
      </div>
    `;
  }).join("");

  GL.app.innerHTML = `
    <div class="layout-canvas-viewport" title="${escapeHtml(canvasViewportHint())}">
      <div class="canvas pc-canvas">
        <div class="canvas-inner">
          ${seatHtml}
        </div>
      </div>
    </div>
  `;
  updateCanvasSeatTimerClasses();
  const vp = GL.app.querySelector(".layout-canvas-viewport");
  const cv = GL.app.querySelector(".pc-canvas");
  if (vp && cv) {
    wireGlobalLayoutCanvasViewport(vp, cv);
    applyGlobalLayoutCanvasTransform(cv);
  }
  refreshGlobalLayoutAlignButtonState();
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

export function updateSeatPanelTimers() {
  const seatCol = getPcSeatColEl();
  if (!seatCol) return;
  const rows = seatCol.querySelectorAll(".seat-manage-row[data-select-seat]");
  if (!rows.length) return;
  const now = Date.now();
  const isAdminView = canManageGlobalLayoutOps();
  const seatByRowKey = new Map((GL.globalSeats || []).map((s) => [getGlobalSeatRowKey(s), s]));
  rows.forEach((row) => {
    const rowKey = String(row.getAttribute("data-select-seat") || "").trim();
    const seat = seatByRowKey.get(rowKey);
    const seatId = String(seat?.seatId || "").trim();
    const hasPending = !!seat && !!GL.pendingSeatAssignments.get(seatId);
    const swapDisplay = seat && !hasPending ? resolveSeatSwapDisplay(seat, now, { isAdminView }) : null;

    if (swapDisplay) {
      row.classList.toggle("is-confirm-blink", swapDisplay.highlight);
      const nameEl = row.querySelector(".seat-manage-name");
      if (nameEl) nameEl.textContent = swapDisplay.name || "-";
    }

    const chip = row.querySelector(".time-chip[data-seat-start]");
    if (chip) {
      // 스왑 반전(15초 간격)으로 이름이 바뀌는 동안 옆 경과 시간도 지금 보여주는 사람
      // 기준(timeBasisMs)으로 같이 갈아끼운다 — 안 그러면 새 이름에 이전 점유자의
      // 훨씬 긴 착석 시간이 그대로 눌러붙어 보인다.
      const basis =
        swapDisplay && swapDisplay.timeBasisMs
          ? swapDisplay.timeBasisMs
          : Number(chip.getAttribute("data-seat-start") || "0");
      if (swapDisplay && swapDisplay.timeBasisMs) {
        chip.setAttribute("data-seat-start", String(swapDisplay.timeBasisMs));
      }
      const elapsed = basis > 0 ? Math.max(0, now - basis) : 0;
      chip.textContent = fmtElapsed(elapsed);
      const cls = timerClass(elapsed);
      chip.classList.remove("t-green", "t-yellow", "t-orange", "t-red");
      chip.classList.add(cls);
    }
  });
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

export function renderSeatPanel() {
  if (layoutIsMobile()) return;
  updateGlobalLayoutMetaCounts(GL.globalSeats);
  const seatCol = getPcSeatColEl();
  if (!seatCol) return;
  capturePanelScroll();
  const selectedWaiting = String(GL.selectedWaitingId || "").trim()
    ? getCurrentTournamentWaiting().find((w) => String(w.id || "").trim() === GL.selectedWaitingId) ||
      resolveSelectedWaitingForAssign()
    : null;
  const sorted = [...GL.globalSeats].sort((a, b) => {
    if (GL.seatSortMode === "time") return compareGlobalSeatsBySeatedTimeOldest(a, b);
    return compareSeatsByCanvasLabel(a, b);
  });
  const existingList = seatCol.querySelector(".global-list");
  const existingPicker = seatCol.querySelector("#seatAddEventPick");
  const nextSeatFp = seatPanelFingerprint(sorted);
  if (nextSeatFp === GL._seatPanelFp && existingList && existingPicker) {
    restorePanelScroll();
    updateSeatPanelTimers();
    return;
  }
  GL._seatPanelFp = nextSeatFp;

  const panelPaletteMap = buildEventBoxPaletteMap(sorted);
  const isAdminViewForPanel = canManageGlobalLayoutOps();
  const rows = sorted
    .map((s) => {
      const seatId = String(s.seatId || "").trim();
      const pending = GL.pendingSeatAssignments.get(seatId) || null;
      const remoteStaged = pending ? [] : getRemoteStagedForSeat(seatId, isAdminViewForPanel);
      const remote = remoteStaged[0] || null;
      const occupied = !isEmptyPerson(String(s.person || "").trim());
      const swapDisplay = occupied && !pending
        ? resolveSeatSwapDisplay(s, Date.now(), { isAdminView: isAdminViewForPanel })
        : null;
      const name = pending
        ? String(pending.waiting?.name || "").trim() || "-"
        : swapDisplay
          ? swapDisplay.name || "-"
          : remote && !occupied
            ? remote.name || "-"
            : "-";
      const remoteLabel = remote ? remoteStagedLabel(remoteStaged, { withName: occupied }) : "";
      const isSelf = occupied && isSeatAssignedToCurrentUser(s, auth.currentUser, GL.userProfile);
      const firestoreDocId = String(s.__firestoreDocId || "").trim();
      const rowKey = getGlobalSeatRowKey(s);
      const paletteClass = getEventBoxPaletteClass(s, panelPaletteMap);
      const selectedRowClass = GL.selectedSeatIds.has(rowKey) ? "selected" : "";
      // 스왑 반전 중(15초 간격으로 이름이 바뀜)엔 지금 보여주는 사람 기준(timeBasisMs)의
      // 경과 시간을 써야 한다 — 안 그러면 새 이름에 이전 점유자의 착석 시간이 붙어 보인다.
      const seatedAt = swapDisplay?.timeBasisMs || getGlobalSeatSeatedAtMs(s);
      const elapsed = seatedAt ? Date.now() - seatedAt : 0;
      const tClass = timerClass(elapsed);
      const isBlinkOn = swapDisplay?.highlight === true;
      const ebMeta = !occupied ? formatSeatPanelEventBoxMeta(s) : "";
      return `
      <div class="seat-manage-row gl-panel-list-row ${paletteClass} ${selectedRowClass} ${seatAlertClass(s, isAdminViewForPanel)} ${pending ? "is-pending-assign" : ""} ${remote ? "is-remote-pending-assign" : ""} ${remote && isRemoteStagedOwnOnly(remoteStaged) ? "is-remote-own" : ""} ${isBlinkOn ? "is-confirm-blink" : ""}" style="${remote ? `--op-color:${escapeHtml(remote.color)}` : ""}" data-select-seat="${escapeHtml(rowKey)}" data-firestore-doc="${escapeHtml(firestoreDocId)}">
        <div class="seat-manage-main seat-manage-main--oneline">
          <div class="seat-manage-namewrap seat-manage-namewrap--with-num">
            <span class="seat-manage-num">${escapeHtml(seatCanvasDigitsOnly(s.label, s.no))}</span>
            ${seatGameRowChipHtml(seatGameState(s))}
            <div class="seat-manage-namecol">
              <span class="seat-manage-name ${occupied || pending || remote ? "" : "is-empty"} ${isSelf ? "is-self" : ""}">${escapeHtml(name)}</span>${remote ? `<span class="seat-remote-stage" style="--op-color:${escapeHtml(remote.color)}">${escapeHtml(remoteLabel)}</span>` : chainPreviewHtml(seatId, "span")}
              ${ebMeta ? `<span class="seat-manage-eb-meta muted">${escapeHtml(ebMeta)}</span>` : ""}
            </div>
          </div>
          <div class="seat-inline-actions">
            ${
              occupied
                ? `<span class="time-chip ${tClass}" data-seat-start="${seatedAt || 0}">${fmtElapsed(elapsed)}</span>`
                : `<span class="seat-manage-empty-dash">-</span>`
            }
            ${
              canManageGlobalLayoutOps() && GL.selectedWaitingId
                ? !occupied
                  ? `<button class="pill-inline" data-assign-seat="${escapeHtml(seatId)}">여기 배치</button>`
                  : `<button class="pill-inline" data-assign-seat="${escapeHtml(seatId)}">대기↔스왑</button>`
                : ``
            }
            ${canManageGlobalLayoutOps() && occupied ? `<button class="pill-inline seat-icon-btn warn" type="button" data-clear-seat="${escapeHtml(seatId)}" title="비우기" aria-label="비우기">🧹</button>` : ``}
            ${
              canManageGlobalLayoutOps()
                ? `<button class="pill-inline seat-icon-btn" type="button" data-rename-seat="${escapeHtml(seatId)}" title="수정" aria-label="수정">⚙</button>`
                : ``
            }
            ${canManageGlobalLayoutOps() ? `<button class="pill-inline seat-icon-btn danger" data-delete-seat="${escapeHtml(seatId)}" data-delete-doc="${escapeHtml(firestoreDocId)}" title="삭제" aria-label="삭제">🗑</button>` : ``}
          </div>
        </div>
      </div>
    `;
    })
    .join("");

  const stored = readPersistedSeatAddForm();
  const baseEb = getDefaultEventBoxForNewSeat();
  const defEb = stored
    ? { eventId: stored.eventId, boxId: stored.boxId || baseEb.boxId }
    : baseEb;
  const seatAddTitle = defEb.eventId && defEb.boxId
    ? `카드 ID는 드롭다운에서 선택합니다. Box ID는 해당 카드(Firestore·기존 좌석) 기준으로 자동 채워지며 필요 시 수정할 수 있습니다. 비우면 ${defEb.eventId} / ${defEb.boxId} 사용.`
    : "index「이벤트 카드 관리」에서 오늘 운영일 카드를 저장한 뒤, 드롭다운에서 카드·Box ID를 선택하세요.";

  const seatAssignBannerHtml =
    canManageGlobalLayoutOps() && selectedWaiting
      ? `
    <div class="mobile-selection-banner layout-seat-assign-banner">
      <span class="badge sel">배치할 대기</span>
      <strong>${escapeHtml(selectedWaiting.name || "")}</strong>
    </div>`
      : "";

  const listHtml = rows || (GL.globalSeatsSnapshotSeen ? `<div class="empty-panel">전역 좌석이 없습니다.</div>` : "");
  if (existingList && existingPicker) {
    existingList.innerHTML = listHtml;
    const orderBtn = seatCol.querySelector("#sortSeatOrderBtn");
    const timeBtn = seatCol.querySelector("#sortSeatTimeBtn");
    if (orderBtn) orderBtn.classList.toggle("active", GL.seatSortMode === "seat");
    if (timeBtn) timeBtn.classList.toggle("active", GL.seatSortMode === "time");
    const existingBanner = seatCol.querySelector(".layout-seat-assign-banner");
    if (seatAssignBannerHtml) {
      if (existingBanner) {
        existingBanner.outerHTML = seatAssignBannerHtml.trim();
      } else {
        existingList.insertAdjacentHTML("beforebegin", seatAssignBannerHtml);
      }
    } else if (existingBanner) {
      existingBanner.remove();
    }
    restorePanelScroll();
    updateGlobalMetaToolbar();
    refreshGlobalLayoutAlignButtonState();
    if (canManageGlobalLayoutOps()) void wireSeatAddEventPicker();
    return;
  }

  seatCol.innerHTML = `
    <div class="gl-panel-seat-toolbar">
      <div
        class="seat-add-one-row global-form-seat-add admin-only ${canManageGlobalLayoutOps() ? "" : "hidden"}"
        title="${escapeHtml(seatAddTitle)}"
      >
        <input
          id="seatLabelInput"
          class="seat-add-input seat-add-input--label"
          type="text"
          placeholder="-"
          autocomplete="off"
          aria-label="Seat 라벨"
        />
        <div class="seat-add-event-pick" id="seatAddEventPick">
          <input type="hidden" id="seatEventInput" value="${escapeHtml(defEb.eventId)}" autocomplete="off" />
          <button
            type="button"
            class="seat-add-event-trigger"
            id="seatAddEventTrigger"
            aria-haspopup="listbox"
            aria-expanded="false"
            aria-label="카드 ID 선택"
          >
            <span class="seat-add-event-trigger-text" id="seatAddEventTriggerText" aria-hidden="true">카드 선택 ▾</span>
          </button>
          <ul class="seat-add-event-list global-seat-edit-modal__select-list" id="seatAddEventList" role="listbox" hidden></ul>
        </div>
        <input
          id="seatBoxInput"
          class="seat-add-input seat-add-input--meta"
          type="text"
          placeholder="-"
          value="${escapeHtml(defEb.boxId)}"
          autocomplete="off"
          aria-label="Box ID (layout boxId)"
        />
        <button
          type="button"
          id="addSeatToolbarBtn"
          class="pill-inline primary seat-meta-btn seat-add-action-btn"
          title="+ Seat 추가"
        >
          추가
        </button>
      </div>
      <div class="seat-sort-row">
        <button id="sortSeatOrderBtn" class="pill-inline ${GL.seatSortMode === "seat" ? "active" : ""}" type="button">Seat순</button>
        <button id="sortSeatTimeBtn" class="pill-inline ${GL.seatSortMode === "time" ? "active" : ""}" type="button" title="앉은 지 오래된 순(타이머 긴 사람이 위), 빈 좌석은 아래">시간순</button>
      </div>
    </div>
    ${seatAssignBannerHtml}
    <div class="global-pc-ops-scroll" data-pc-scroll="seat">
      <div class="global-list">
        ${listHtml}
      </div>
    </div>
  `;
  restorePanelScroll();
  updateGlobalMetaToolbar();
  refreshGlobalLayoutAlignButtonState();
  if (canManageGlobalLayoutOps()) void wireSeatAddEventPicker();
}
