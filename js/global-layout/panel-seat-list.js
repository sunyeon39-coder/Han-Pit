/** 통합 배치도 오른쪽 패널 — Seat 목록 그리기·타이머, 새 좌석 기본 카드 — panel-ui.js 에서 분리 */
import { auth } from "../firebase.js";
import { isSeatAssignedToCurrentUser } from "../layout/layout-main-identity.js";
import { layoutIsMobile } from "../layout/layout-main-route-env.js";
import { GL } from "./state.js";
import { updateGlobalLayoutMetaCounts } from "./meta-ui.js";
import {
  compareGlobalSeatsBySeatedTimeOldest,
  compareSeatsByCanvasLabel,
  escapeHtml,
  fmtElapsed,
  getGlobalSeatRowKey,
  getGlobalSeatSeatedAtMs,
  isEmptyPerson,
  resolveSeatEventBox,
  resolveSeatSwapDisplay,
  seatCanvasDigitsOnly,
  timerClass
} from "./utils.js";
import { getPcSeatColEl } from "./pc-panel-split.js";
import { getCurrentTournamentWaiting, resolveSelectedWaitingForAssign } from "./waiting.js";
import { chainPreviewLabelForSeat, getRotationConfig, listChainPreviews } from "./rotation-chain.js";
import { dealerGamesSeatFingerprint, seatGameRowChipHtml, seatGameState } from "./dealer-games.js";
import { updateGlobalMetaToolbar } from "./toolbar.js";
import { refreshGlobalLayoutAlignButtonState } from "./canvas-viewport.js";
import { getSeatAddEventsCache, wireSeatAddEventPicker } from "./seat-add-event-picker.js";
import { readPersistedSeatAddForm } from "./seat-add-form-persist.js";
import { getEventCardIdFromRecord } from "../shared/tournament-event-instance.js";
import { buildEventBoxPaletteMap, getEventBoxPaletteClass } from "./event-box-palette.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import { seatAlertClass } from "../shared/seat-alert.js";
import {
  getRemoteStagedForSeat,
  isRemoteStagedOwnOnly,
  remoteStagedFingerprint,
  remoteStagedLabel
} from "./remote-staged-seats.js";
import { capturePanelScroll, restorePanelScroll } from "./panel-scroll.js";

function rotationConfigFingerprint() {
  const c = getRotationConfig();
  return `${c.enabled ? 1 : 0}:${Object.entries(c.chains || {})
    .map(([id, ch]) => `${id}=${ch?.enabled === false ? 0 : 1}/${(ch?.seatIds || []).join(",")}`)
    .join(";")}`;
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

export function chainPreviewHtml(seatId, tag = "div") {
  const p = chainPreviewLabelForSeat(seatId, chainPreviewsForRender());
  if (!p) return "";
  return `<${tag} class="seat-chain-stage ${p.kind === "planned" ? "is-planned" : ""}" title="밀어내기 교대 ${p.kind === "planned" ? "확정 대기" : "임시 배치"}">${escapeHtml(p.text)}</${tag}>`;
}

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
