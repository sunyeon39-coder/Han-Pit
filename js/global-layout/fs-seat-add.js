/** 전역 좌석 추가 (빠른 추가·폼·값 지정) — fs-seat-crud.js 에서 분리 */
import { db } from "../firebase.js";
import { isUnassignedEventBox } from "./unassigned-seat.js";
import { doc, serverTimestamp, setDoc } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { GL } from "./state.js";
import {
  buildGlobalSeatDocId,
  isValidLayoutRouteIdPart,
  isValidSeatLabel,
  looksLikeDisplayTitleNotId,
  makeUid
} from "./utils.js";
import { loadArchivedSeatHistory } from "../shared/seat-history-archive.js";
import { getDefaultEventBoxForNewSeat } from "./panel-ui.js";
import { ensureLayoutEventShellForGlobalOps, syncLayoutProjection, validateLayoutEventForGlobalOps } from "./fs-layout-projection.js";
import { syncSeatAddEventPickerFromHidden } from "./seat-add-event-picker.js";
import { writePersistedSeatAddForm } from "./seat-add-form-persist.js";
import { pushGlobalUndo } from "./undo-stack.js";
import { flushOptimisticGlobalLayoutUi } from "./optimistic-seat-mutation.js";
import { markGlobalLayoutLocalMutation, markSkipSeatRecovery } from "./layout-mutation-guard.js";

export async function addGlobalSeatQuick(rawLabel = "") {
  const label = String(rawLabel || "").trim();
  if (!label) {
    alert("Seat 라벨을 입력하세요.");
    return;
  }
  const fallbackEb = getDefaultEventBoxForNewSeat();
  await addGlobalSeatCore({
    label,
    eventId: fallbackEb.eventId,
    boxId: fallbackEb.boxId,
    clearFormInputs: false
  });
}

export async function addGlobalSeat() {
  const seatLabelInput = document.getElementById("seatLabelInput");
  const seatEventInput = document.getElementById("seatEventInput");
  const seatBoxInput = document.getElementById("seatBoxInput");
  const label = String(seatLabelInput?.value || "").trim();
  const fallbackEb = getDefaultEventBoxForNewSeat();
  const eventId = String(seatEventInput?.value || "").trim() || fallbackEb.eventId;
  const boxId = String(seatBoxInput?.value || "").trim() || fallbackEb.boxId;
  await addGlobalSeatCore({
    label,
    eventId,
    boxId,
    clearFormInputs: true
  });
}

/** 모바일 Seat 추가 모달 등 — DOM 없이 카드·Box 지정 */
export async function addGlobalSeatFromValues({ label = "", eventId = "", boxId = "", x = 0, y = 0 } = {}) {
  return addGlobalSeatCore({
    label,
    eventId,
    boxId,
    x,
    y,
    clearFormInputs: false
  });
}

async function addGlobalSeatCore({ label = "", eventId = "", boxId = "", x = 0, y = 0, clearFormInputs = false } = {}) {
  // 배치 칸을 눌러 만들 때 그 칸 위치 — 없으면 예전처럼 (0, 0)
  const posX = Math.max(0, Math.round(Number(x) || 0));
  const posY = Math.max(0, Math.round(Number(y) || 0));
  const lid = String(label || "").trim();
  const eid = String(eventId || "").trim();
  const bid = String(boxId || "").trim();
  if (!lid) {
    alert("Seat 라벨을 입력하세요.");
    return;
  }
  if (!eid || !bid) {
    alert("eventId와 boxId를 입력하거나, index에서 이벤트 카드를 선택한 뒤 다시 시도하세요.");
    return;
  }
  if (!isValidLayoutRouteIdPart(eid) || !isValidLayoutRouteIdPart(bid)) {
    alert(
      "카드 ID / Box ID 형식이 올바르지 않습니다. (비어 있지 않고, / 나 __ 는 사용할 수 없습니다.)\nindex「카드 관리」에 표시된 값을 확인하세요."
    );
    return;
  }
  if (looksLikeDisplayTitleNotId(eid)) {
    alert(
      "EVENT 칸에는 카드 제목이 아니라 카드 ID(예: 숫자·event_1)를 넣어야 합니다.\nindex「카드 관리」에서 해당 카드를 선택하면 카드 ID·Box ID가 보입니다."
    );
    return;
  }

  if (!isValidSeatLabel(lid)) {
    alert("Seat 라벨은 영문/숫자 기준으로 입력해주세요. (예: 1, A1, VIP_1)");
    return;
  }

  const now = Date.now();
  const seatId = `seat_${makeUid("g").slice(-8)}`;
  const order = GL.globalSeats.length + 1;
  const docId = buildGlobalSeatDocId(eid, bid, seatId);
  // 이벤트 미지정(회색) Seat — 배치도 투영·카드 확인·이력 이어받기 없이 Seat 문서만 만든다
  const unassigned = isUnassignedEventBox(eid, bid);

  const optimistic = {
    seatId,
    label: lid,
    no: order,
    order,
    x: posX,
    y: posY,
    person: "비어있음",
    personUid: "",
    personEmail: "",
    seatedAt: null,
    status: "empty",
    tournamentId: GL.tournamentId,
    mappedEventId: eid,
    currentEventId: eid,
    boxId: bid,
    sourceLayoutDocId: `${eid}__${bid}`,
    __firestoreDocId: docId,
    __localAddedAt: now
  };
  // setDoc 이전의 await 구간에서 실시간 스냅샷이 도착해 낙관적 좌석을 지우지 못하도록 가드.
  markGlobalLayoutLocalMutation();
  markSkipSeatRecovery();
  const existingIdx = GL.globalSeats.findIndex((s) => String(s.seatId || "").trim() === seatId);
  if (existingIdx >= 0) GL.globalSeats[existingIdx] = { ...GL.globalSeats[existingIdx], ...optimistic };
  else GL.globalSeats.push(optimistic);
  flushOptimisticGlobalLayoutUi();
  // 시간 기준 가드(markGlobalLayoutLocalMutation/RECENT_LOCAL_SEAT_MS)만으로는 네트워크가
  // 느려서 setDoc 이 오래 걸리는 경우 유예 시간이 지나 버려 캔버스에서 좌석이 사라질 수
  // 있었다. setDoc 이 실제로 끝날 때까지는 이 seatId 를 "생성 중"으로 표시해 realtime
  // 스냅샷 병합 로직이 시간과 무관하게 보존하도록 한다.
  GL.pendingLocalSeatIds.add(seatId);

  try {
    if (!unassigned) await ensureLayoutEventShellForGlobalOps(eid, bid);
    const layoutGate = unassigned
      ? { ok: true }
      : await validateLayoutEventForGlobalOps(eid, bid, {
          ensureShell: true,
          trustGlobalSeats: true
        });
    if (!layoutGate.ok) {
      const rollbackIdx = GL.globalSeats.findIndex((s) => String(s.seatId || "").trim() === seatId);
      if (rollbackIdx >= 0) GL.globalSeats.splice(rollbackIdx, 1);
      flushOptimisticGlobalLayoutUi();
      GL.pendingLocalSeatIds.delete(seatId);
      alert(layoutGate.message);
      return;
    }

    // 같은 카드ID·박스·라벨로 예전에 삭제된 좌석이 있으면 그 배치 이력을 이어받는다.
    const restoredHistory = unassigned
      ? []
      : await loadArchivedSeatHistory(GL.tournamentId, {
          eventId: eid,
          boxId: bid,
          label: lid
        });
    if (restoredHistory.length) {
      const liveIdx = GL.globalSeats.findIndex((s) => String(s.seatId || "").trim() === seatId);
      if (liveIdx >= 0) GL.globalSeats[liveIdx] = { ...GL.globalSeats[liveIdx], seatHistory: restoredHistory };
      flushOptimisticGlobalLayoutUi();
    }

    await setDoc(
      doc(db, "tournaments", GL.tournamentId, "global_seats", docId),
      {
        seatId,
        label: lid,
        no: order,
        order,
        x: posX,
        y: posY,
        person: "비어있음",
        personUid: "",
        personEmail: "",
        seatedAt: null,
        status: "empty",
        tournamentId: GL.tournamentId,
        mappedEventId: eid,
        currentEventId: eid,
        boxId: bid,
        sourceLayoutDocId: `${eid}__${bid}`,
        updatedAt: now,
        updatedAtServer: serverTimestamp(),
        ...(restoredHistory.length ? { seatHistory: restoredHistory } : {})
      },
      { merge: true }
    );
    // setDoc 이 끝났으니 더 이상 "생성 중"으로 보호할 필요가 없다 — 이후 스냅샷은
    // 이 seatId 를 정상적으로 포함해야 한다.
    GL.pendingLocalSeatIds.delete(seatId);

    if (!unassigned) {
      await syncLayoutProjection(eid, bid);
      sessionStorage.setItem("eventId", eid);
      sessionStorage.setItem("boxId", bid);
    }
    pushGlobalUndo({
      kind: "add_seat",
      seatId,
      eventId: eid,
      boxId: bid,
      firestoreDocId: docId,
      seatSnapshot: {
        seatId,
        label: lid,
        no: order,
        order,
        x: posX,
        y: posY,
        person: "비어있음",
        personUid: "",
        personEmail: "",
        seatedAt: null,
        status: "empty",
        tournamentId: GL.tournamentId,
        mappedEventId: eid,
        currentEventId: eid,
        boxId: bid,
        sourceLayoutDocId: `${eid}__${bid}`,
        __firestoreDocId: docId
      }
    });
  } catch (err) {
    const rollbackIdx = GL.globalSeats.findIndex((s) => String(s.seatId || "").trim() === seatId);
    if (rollbackIdx >= 0) GL.globalSeats.splice(rollbackIdx, 1);
    flushOptimisticGlobalLayoutUi();
    GL.pendingLocalSeatIds.delete(seatId);
    throw err;
  } finally {
    // 위 경로들에서 빠뜨린 게 있어도 여기서 최종적으로 정리한다(플래그 영구 잔류 방지).
    GL.pendingLocalSeatIds.delete(seatId);
  }

  if (clearFormInputs) {
    const seatLabelInput = document.getElementById("seatLabelInput");
    const seatEventInput = document.getElementById("seatEventInput");
    const seatBoxInput = document.getElementById("seatBoxInput");
    if (seatLabelInput) seatLabelInput.value = "";
    if (seatEventInput) seatEventInput.value = eid;
    if (seatBoxInput) seatBoxInput.value = bid;
    writePersistedSeatAddForm(eid, bid);
    syncSeatAddEventPickerFromHidden();
  }
}
