import { auth } from "../firebase.js";
import { deleteDoc, setDoc } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";

import { canUseTournamentOps } from "../shared/auth-helpers.js";
import { ensureTournamentContextOrAlert, getTournamentId } from "./core-utils.js";
import { IX } from "./state.js";
import { getEventDocRef } from "./event-cards-firestore-refs.js";
import {
  getEventCardIdFromRecord,
  isValidEventCardPart,
  normalizeEventCardDate,
  parseEventInstanceDocId
} from "../shared/tournament-event-instance.js";
import { resolveEventDocIdFromForm, resolveSelectedEventDocId } from "./event-cards-ids.js";
import { ensureLayoutEventShellAfterCardSave } from "./event-cards-layout-shell.js";
import {
  forceCheckOutUsersForDeletedEvent,
  purgeDeletedEventData
} from "./event-cards-delete-cleanup.js";
import { upsertIndexEventInCache, removeIndexEventFromCache } from "./event-cards-loaders.js";
import { getFormCardGame, saveCardGame, setFormCardGame } from "./event-card-games.js";

function canManageCurrentTournamentOps() {
  const tournamentId = getTournamentId();
  if (!tournamentId) return false;
  return canUseTournamentOps(auth.currentUser?.email, IX.currentUserProfile, tournamentId);
}

export async function saveEventCard() {
  // 고른 게임은 저장 시작 전에 잡아 둔다 — 카드 문서를 쓰는 동안 카드 목록이 새로 그려지면서
  // 폼의 게임 줄이 예전 값(없음)으로 돌아가, 그 뒤에 읽으면 게임이 저장되지 않았다
  const formGame = getFormCardGame();
  const tournamentId = ensureTournamentContextOrAlert();
  if (!tournamentId) return;
  if (!canManageCurrentTournamentOps()) {
    alert("이 대회에 대한 운영 권한이 없습니다.");
    return;
  }

  const cardId = IX.eventCardId.value.trim();
  const boxId = IX.eventCardBoxId.value.trim();
  const date = normalizeEventCardDate(IX.eventCardDate.value.trim());

  if (!cardId) {
    alert("카드 ID를 입력하세요.");
    return;
  }

  if (!isValidEventCardPart(cardId)) {
    alert("카드 ID에 /, __, ~ 문자는 사용할 수 없습니다.");
    return;
  }

  if (!boxId || !isValidEventCardPart(boxId)) {
    alert("유효한 Box ID를 입력하세요. /, __, ~ 문자는 사용할 수 없습니다.");
    return;
  }

  if (!date) {
    alert("날짜를 입력하세요.");
    return;
  }

  let docId = resolveEventDocIdFromForm();
  if (!docId) {
    alert("카드 정보가 올바르지 않습니다.");
    return;
  }

  const selectedDocId = String(IX.eventCardSelect?.value || "").trim();
  if (
    selectedDocId &&
    selectedDocId !== docId &&
    !parseEventInstanceDocId(selectedDocId)
  ) {
    const prev = IX.events.find((e) => String(e.id || "") === selectedDocId);
    if (
      prev &&
      normalizeEventCardDate(prev.date) === date &&
      getEventCardIdFromRecord(prev) === cardId &&
      String(prev.boxId || "") === boxId
    ) {
      docId = selectedDocId;
    }
  }

  const titleRaw = IX.eventCardTitle.value.trim();
  const title = titleRaw || `Event ${cardId}`;
  if (!titleRaw) IX.eventCardTitle.value = title;

  try {
    await setDoc(
      getEventDocRef(docId),
      {
        cardId,
        boxId,
        date,
        title,
        start: IX.eventCardStart.value.trim(),
        close: IX.eventCardClose.value.trim()
      },
      { merge: true }
    );

    await ensureLayoutEventShellAfterCardSave({
      tournamentId,
      eventId: docId,
      boxId
    });

    upsertIndexEventInCache(
      {
        id: docId,
        cardId,
        boxId,
        date,
        title,
        start: IX.eventCardStart.value.trim(),
        close: IX.eventCardClose.value.trim()
      },
      tournamentId
    );

    let gameNote = "";
    try {
      await saveCardGame(docId, formGame);
      setFormCardGame(formGame);
    } catch (gameErr) {
      console.warn("card game save:", gameErr);
      gameNote = "\n(게임 설정은 저장하지 못했습니다. 다시 저장해 주세요.)";
    }

    alert(
      "카드가 저장되었습니다.\n같은 카드 ID·Box ID라도 날짜가 다르면 별도 카드로 생성됩니다." + gameNote
    );
  } catch (err) {
    console.error(err);
    alert("카드 저장에 실패했습니다.");
  }
}

export async function deleteEventCardCurrent() {
  const tournamentId = ensureTournamentContextOrAlert();
  if (!tournamentId) return;
  if (!canManageCurrentTournamentOps()) {
    alert("이 대회에 대한 운영 권한이 없습니다.");
    return;
  }

  const docId = resolveSelectedEventDocId();
  // 폼 입력값을 고쳐 둔 상태에서 삭제해도 실제 삭제 대상(드롭다운 선택 카드) 기준으로 정리한다
  const selected = IX.events.find((e) => String(e.id || "") === docId) || null;
  const parsed = parseEventInstanceDocId(docId);
  const cardId = String(selected?.cardId || parsed?.cardId || IX.eventCardId.value).trim();
  const boxId = String(selected?.boxId || parsed?.boxId || IX.eventCardBoxId.value).trim();

  if (!docId) {
    alert("삭제할 카드가 없습니다.");
    return;
  }

  const ok = confirm(
    `"${cardId || docId}" (${selected?.date || parsed?.date || IX.eventCardDate?.value || "날짜 없음"}) 카드를 삭제할까요?\n배치 중인 딜러는 강제 퇴근 처리되고,\n이 이벤트의 좌석·배치 이력·배치도 데이터도 모두 삭제됩니다.`
  );
  if (!ok) return;

  try {
    const { affectedUsers } = await forceCheckOutUsersForDeletedEvent({
      eventId: docId,
      boxId
    });

    await purgeDeletedEventData({ eventId: docId });

    await deleteDoc(getEventDocRef(docId));

    removeIndexEventFromCache(docId, tournamentId);

    alert(
      affectedUsers.length
        ? `카드가 삭제되었습니다.\n배치 중이던 ${affectedUsers.length}명은 강제 퇴근 처리되었습니다.`
        : "카드가 삭제되었습니다."
    );
  } catch (err) {
    console.error(err);
    alert("카드 삭제에 실패했습니다.");
  }
}
