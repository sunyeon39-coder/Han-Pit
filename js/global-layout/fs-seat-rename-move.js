/** 전역 좌석 번호 바꾸기·카드(이벤트) 일괄 이동과 그 보조 함수 — fs-seat-crud.js 에서 분리 */
import { buildSeatAssignedNotificationWrite, buildSeatAssignedTargetUrl } from "../shared/seat-notification-push.js";
import { db } from "../firebase.js";
import { doc, getDoc, serverTimestamp, setDoc, updateDoc } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { getGlobalSeatDocRef } from "./global-seat-doc-refs.js";
import { GL } from "./state.js";
import {
  buildGlobalSeatDocId,
  getAttendanceRef,
  getProjectionDocId,
  isEmptyPerson,
  isValidLayoutRouteIdPart,
  isValidSeatLabel,
  looksLikeDisplayTitleNotId,
  parseGlobalSeatDocId
} from "./utils.js";
import { getSeatById, refreshGlobalLayoutPcOpsPanel, renderSeats } from "./panel-ui.js";
import {
  ensureLayoutEventShellForGlobalOps,
  resolveTournamentEventCardId,
  syncLayoutProjection
} from "./fs-layout-projection.js";
import { fetchEventCardsForSeatEdit, resolveEventIdForSave } from "./tournament-events.js";
import { flushOptimisticGlobalLayoutUi } from "./optimistic-seat-mutation.js";
import { markGlobalLayoutLocalMutation, markSkipSeatRecovery } from "./layout-mutation-guard.js";
import {
  clearDuplicatePersonSeatsExcept,
  deleteOrphanGlobalSeatDocsForSeatId,
  seatCardPairDiffers,
  findGlobalSeatDocRef
} from "./fs-seat-rename-helpers.js";

// 예전 import 경로 유지
export { syncLayoutProjectionKeys } from "./fs-seat-rename-helpers.js";
export { bulkMoveSeatsToCard } from "./fs-seat-bulk-move.js";

/**
 * Seat 라벨·카드 ID(eventId)·Box ID 변경 (모달 등에서 호출)
 * @returns {Promise<{ ok: boolean, shouldOfferLayout?: { eventId: string, boxId: string } | null }>}
 */
export async function applyGlobalSeatRename(
  targetSeatIdIn = "",
  nextLabelIn = "",
  nextEventIdIn = "",
  nextBoxIdIn = "",
  opts = {}
) {
  const targetSeatId = String(targetSeatIdIn || "").trim();
  const nextLabel = String(nextLabelIn || "").trim();
  const nextEventId = String(nextEventIdIn || "").trim();
  const nextBoxId = String(nextBoxIdIn || "").trim();

  if (!targetSeatId) return { ok: false };

  if (!nextLabel) {
    alert("Seat 라벨은 비울 수 없습니다.");
    return { ok: false };
  }
  if (!isValidSeatLabel(nextLabel)) {
    alert("Seat 라벨은 영문/숫자 기준으로 입력해주세요. (예: 1, A1, VIP_1)");
    return { ok: false };
  }
  if (!nextEventId || !nextBoxId) {
    alert("카드 ID(eventId)와 Box ID를 모두 입력해주세요.");
    return { ok: false };
  }

  if (!isValidLayoutRouteIdPart(nextEventId) || !isValidLayoutRouteIdPart(nextBoxId)) {
    alert(
      "카드 ID / Box ID 형식이 올바르지 않습니다. (비어 있지 않고, / 나 __ 는 사용할 수 없습니다.)\nindex「카드 관리」·layout 주소창의 eventId·boxId를 확인하세요."
    );
    return { ok: false };
  }
  const seat = getSeatById(targetSeatId);
  if (!seat) {
    alert("Seat를 찾을 수 없습니다.");
    return { ok: false };
  }

  // 모달이 이미 받아 둔 카드 목록이 있으면 다시 읽지 않는다
  const cachedCards = Array.isArray(opts?.eventCards) && opts.eventCards.length ? opts.eventCards : null;

  // 빠른 길 — 라벨만 바뀐 경우: 화면에 먼저 반영하고, 문서 읽기 없이 쓰기 한 번만 한다.
  // 예전엔 카드 목록·문서 찾기 읽기를 기다린 뒤 쓰기까지 기다려서 저장이 1~3초 걸렸다 (2026-12-25)
  if (cachedCards) {
    const rawEvent = String(seat.currentEventId || seat.mappedEventId || "").trim();
    const resolvedNext = resolveEventIdForSave(nextEventId, cachedCards) || nextEventId;
    const prevLabelFast = String(seat.label ?? seat.no ?? "").trim();
    const movedFast = seatCardPairDiffers(rawEvent, String(seat.boxId || "").trim(), resolvedNext, nextBoxId, cachedCards);
    const fastRef = !movedFast && nextLabel !== prevLabelFast ? getGlobalSeatDocRef(seat, GL.tournamentId) : null;
    if (fastRef) {
      const setLocalLabel = (label) => {
        const i = GL.globalSeats.findIndex((x) => String(x.seatId || "").trim() === targetSeatId);
        if (i >= 0) GL.globalSeats[i] = { ...GL.globalSeats[i], label };
        refreshGlobalLayoutPcOpsPanel();
        renderSeats(GL.globalSeats);
      };
      markGlobalLayoutLocalMutation();
      setLocalLabel(nextLabel);
      try {
        await updateDoc(fastRef, { label: nextLabel, updatedAt: Date.now(), updatedAtServer: serverTimestamp() });
        void syncLayoutProjection(resolvedNext, nextBoxId).catch((err) =>
          console.error("syncLayoutProjection (rename) error:", err)
        );
        return { ok: true, shouldOfferLayout: null };
      } catch (err) {
        setLocalLabel(prevLabelFast);
        // 문서 ID 가 예상과 다르면(not-found) 아래 원래 경로로 문서를 찾아 다시 저장한다
        if (String(err?.code || "") !== "not-found") throw err;
      }
    }
  }

  // 카드 목록 조회와 이 Seat의 실제 문서 찾기는 서로 결과가 필요 없는 독립적인 읽기다 —
  // 예전엔 순서대로 기다려서(각각 네트워크 왕복 1번씩) 저장 버튼을 누르자마자 그 두 배의
  // 지연이 그대로 느껴졌다. 동시에 보내 왕복 1번 분량으로 줄인다.
  const [eventCards, foundDoc] = await Promise.all([
    cachedCards || fetchEventCardsForSeatEdit().catch((err) => {
      console.error("fetchEventCardsForSeatEdit error:", err);
      return [];
    }),
    findGlobalSeatDocRef(targetSeatId, [])
  ]);

  if (!foundDoc?.snap?.exists()) {
    alert("Firestore에서 이 Seat 문서를 찾을 수 없습니다. 새로고침 후 다시 시도해 주세요.");
    return { ok: false };
  }

  const resolvedNextEventId = resolveEventIdForSave(nextEventId, eventCards) || nextEventId;
  const knownCard = eventCards.some((ev) => String(ev?.id || "").trim() === resolvedNextEventId);
  if (!knownCard && looksLikeDisplayTitleNotId(resolvedNextEventId)) {
    alert(
      "카드는 목록에서 선택해 주세요.\nindex「카드 관리」에 등록된 카드만 사용할 수 있습니다."
    );
    return { ok: false };
  }

  const prevEventId = foundDoc.eventId;
  const prevBoxId = foundDoc.boxId;
  const rawSeatEvent = String(seat.currentEventId || seat.mappedEventId || "").trim();

  const prevLabel = String(seat.label ?? seat.no ?? "").trim();
  const moved = seatCardPairDiffers(
    prevEventId || rawSeatEvent,
    prevBoxId,
    resolvedNextEventId,
    nextBoxId,
    eventCards
  );
  if (!moved && nextLabel === prevLabel) {
    alert("변경된 내용이 없습니다. 다른 카드를 선택했는지 확인해 주세요.");
    return { ok: false };
  }

  const oldRef = foundDoc.ref;
  const newDocId = buildGlobalSeatDocId(resolvedNextEventId, nextBoxId, targetSeatId);
  const newRef = doc(db, "tournaments", GL.tournamentId, "global_seats", newDocId);
  const now = Date.now();

  // rename/이동은 여러 번의 순차 Firestore 읽기·쓰기를 거치는 긴 비동기 작업이라,
  // 그 사이 실시간 global_seats 스냅샷(자신의 쓰기가 트리거한 것 포함)이 GL.globalSeats를
  // 통째로 덮어써 방금 수정 중인 Seat가 목록에서 사라지는 사고가 날 수 있다.
  // addGlobalSeatCore/deleteGlobalSeat와 동일하게 작업 내내 가드를 걸어둔다.
  GL.seatMutationInFlight = true;
  markGlobalLayoutLocalMutation();
  markSkipSeatRecovery();
  try {
    if (!moved) {
      await setDoc(
        oldRef,
        {
          label: nextLabel,
          updatedAt: now,
          updatedAtServer: serverTimestamp()
        },
        { merge: true }
      );

      const idxLabel = GL.globalSeats.findIndex((s) => String(s.seatId || "").trim() === targetSeatId);
      if (idxLabel >= 0) GL.globalSeats[idxLabel] = { ...GL.globalSeats[idxLabel], label: nextLabel };
      refreshGlobalLayoutPcOpsPanel();
      renderSeats(GL.globalSeats);
      // layout_events 프로젝션은 다른 화면(카드/Box 전용 배치도)용 캐시일 뿐이고, 실제
      // 좌석 데이터·이 화면은 이미 위에서 다 반영됐다 — 저장 버튼이 이 추가 조회+쓰기가
      // 끝날 때까지 기다릴 이유가 없어 기다리지 않고 백그라운드로 흘려보낸다.
      void syncLayoutProjection(resolvedNextEventId, nextBoxId).catch((err) =>
        console.error("syncLayoutProjection (rename) error:", err)
      );
      return { ok: true, shouldOfferLayout: null };
    }

    // 배치도 껍데기 문서 확인(최대 2개)과 새 Seat 문서 존재 확인은 서로 독립적 — 동시에 (2026-12-25)
    const oldDocIdEarly = foundDoc.ref.id;
    const [, , newSnapEarly] = await Promise.all([
      ensureLayoutEventShellForGlobalOps(resolvedNextEventId, nextBoxId),
      prevEventId !== resolvedNextEventId || prevBoxId !== nextBoxId
        ? ensureLayoutEventShellForGlobalOps(prevEventId, prevBoxId)
        : null,
      oldDocIdEarly !== newDocId ? getDoc(newRef) : null
    ]);

    const syncPrevParsed =
      parseGlobalSeatDocId(foundDoc.ref.id, targetSeatId) || {
        eventId: prevEventId,
        boxId: prevBoxId
      };

    const oldDocId = foundDoc.ref.id;
    let orphanCleanup = null;
    if (oldDocId === newDocId) {
      await setDoc(
        oldRef,
        {
          label: nextLabel,
          updatedAt: now,
          updatedAtServer: serverTimestamp()
        },
        { merge: true }
      );
    } else {
      const newSnap = newSnapEarly || (await getDoc(newRef));
      if (newSnap.exists()) {
        alert(
          `대상 카드(${nextEventId}) / Box(${nextBoxId})에 이미 같은 Seat ID(${targetSeatId})가 있습니다.\n` +
            `대기 중인 문서를 정리하거나 다른 Seat ID를 쓰는 배치도를 선택해 주세요.`
        );
        return { ok: false };
      }
      const oldSnap = foundDoc?.snap || (await getDoc(oldRef));
      if (!oldSnap.exists()) {
        alert("원본 Seat 문서를 찾을 수 없습니다.");
        return { ok: false };
      }
      const base = oldSnap.data() || {};
      await setDoc(
        newRef,
        {
          ...base,
          seatId: targetSeatId,
          label: nextLabel,
          mappedEventId: resolvedNextEventId,
          currentEventId: resolvedNextEventId,
          boxId: nextBoxId,
          sourceLayoutDocId: getProjectionDocId(resolvedNextEventId, nextBoxId),
          tournamentId: GL.tournamentId,
          updatedAt: now,
          updatedAtServer: serverTimestamp()
        },
        { merge: true }
      );
      orphanCleanup = deleteOrphanGlobalSeatDocsForSeatId(targetSeatId, newDocId);
    }

    // 이 화면의 Seat 를 새 카드·Box 로 옮겨 그린다 — Seat 문서 저장 직후 한 번(화면 먼저 반영),
    // 나머지 정리(중복 좌석·출석·알림)가 끝난 뒤 한 번 더(그 사이 스냅샷이 덮어쓴 경우 대비)
    const applyLocalMovedSeat = () => {
      const idx = GL.globalSeats.findIndex((s) => String(s.seatId || "").trim() === targetSeatId);
      const updatedSeat = {
        ...(idx >= 0 ? GL.globalSeats[idx] : seat),
        seatId: targetSeatId,
        label: nextLabel,
        currentEventId: resolvedNextEventId,
        mappedEventId: resolvedNextEventId,
        boxId: nextBoxId,
        sourceLayoutDocId: getProjectionDocId(resolvedNextEventId, nextBoxId),
        __firestoreDocId: oldDocId !== newDocId ? newDocId : foundDoc.ref.id
      };
      if (idx >= 0) {
        GL.globalSeats[idx] = updatedSeat;
      } else {
        // 비동기 처리 도중 실시간 스냅샷이 로컬 배열을 갈아치워 targetSeatId 항목이 없어졌을 수 있다.
        // 이 경우에도 방금 수정한 Seat를 목록에서 잃지 않도록 다시 추가한다.
        GL.globalSeats.push(updatedSeat);
      }
      GL.globalSeats = GL.globalSeats.filter((s, i, arr) => {
        const sid = String(s.seatId || "").trim();
        if (sid !== targetSeatId) return true;
        const eid = String(s.currentEventId || s.mappedEventId || "").trim();
        const bx = String(s.boxId || "").trim();
        const isCanonical =
          eid === resolvedNextEventId && bx === nextBoxId;
        if (!isCanonical) return false;
        const firstCanon = arr.findIndex((x) => {
          if (String(x.seatId || "").trim() !== sid) return false;
          const xe = String(x.currentEventId || x.mappedEventId || "").trim();
          const xb = String(x.boxId || "").trim();
          return xe === resolvedNextEventId && xb === nextBoxId;
        });
        return i === firstCanon;
      });
      refreshGlobalLayoutPcOpsPanel();
      renderSeats(GL.globalSeats);
    };
    applyLocalMovedSeat();
    if (orphanCleanup) await orphanCleanup;

    const personName = String(seat.person || "").trim();
    const projectionKeys = new Set();
    if (!isEmptyPerson(personName)) {
      const dupKeys = await clearDuplicatePersonSeatsExcept(
        {
          uid: String(seat.personUid || "").trim(),
          email: String(seat.personEmail || "").trim(),
          name: personName
        },
        targetSeatId,
        now
      );
      dupKeys.forEach((k) => projectionKeys.add(k));
    }

    const uid = String(seat.personUid || "").trim();
    if (uid) {
      const eventCardLabel = await resolveTournamentEventCardId(resolvedNextEventId);
      // 출석 문서와 알림 문서는 서로 독립적인 쓰기라 굳이 순서대로 기다릴 필요가 없다.
      await Promise.all([
        setDoc(
          getAttendanceRef(db, GL.tournamentId, uid),
          {
            uid,
            tournamentId: GL.tournamentId,
            currentSeatLabel: nextLabel,
            currentEventId: resolvedNextEventId,
            currentBoxId: nextBoxId,
            currentSeatId: targetSeatId,
            updatedAt: now,
            updatedAtServer: serverTimestamp()
          },
          { merge: true }
        ),
        setDoc(
          doc(db, "layout_notifications", uid),
          {
            ...buildSeatAssignedNotificationWrite(uid, {
              tournamentId: GL.tournamentId,
              eventId: resolvedNextEventId,
              eventTitle: eventCardLabel,
              boxId: nextBoxId,
              seatId: targetSeatId,
              seatLabel: nextLabel,
              targetUrl: buildSeatAssignedTargetUrl(GL.tournamentId, resolvedNextEventId, nextBoxId),
              message: `${eventCardLabel} / Seat ${nextLabel} ${
                oldDocId !== newDocId ? "배치(카드·Box)가 변경되었습니다." : "라벨이 변경되었습니다."
              }`,
              createdAt: now,
              updatedAt: now,
              updatedAtServer: serverTimestamp()
            })
          },
          { merge: true }
        )
      ]);
    }

    applyLocalMovedSeat();
    if (oldDocId !== newDocId) {
      projectionKeys.add(`${syncPrevParsed.eventId}__${syncPrevParsed.boxId}`);
      projectionKeys.add(`${resolvedNextEventId}__${nextBoxId}`);
    } else {
      projectionKeys.add(`${resolvedNextEventId}__${nextBoxId}`);
    }

    // layout_events 프로젝션(다른 화면용 캐시)은 실제 저장·이 화면 반영과 무관하게
    // 뒤에서 흘려보낸다 — 카드/Box를 옮길 때 이게 순서대로(최대 2번) 끝날 때까지
    // 저장 버튼이 멈춰 있을 이유가 없다.
    for (const key of projectionKeys) {
      const sep = key.lastIndexOf("__");
      if (sep < 0) continue;
      const e = key.slice(0, sep).trim();
      const b = key.slice(sep + 2).trim();
      if (e && b) {
        void syncLayoutProjection(e, b).catch((err) =>
          console.error("syncLayoutProjection (rename/move) error:", err)
        );
      }
    }

    const shouldOfferLayout =
      oldDocId !== newDocId ? { eventId: resolvedNextEventId, boxId: nextBoxId } : null;

    return { ok: true, shouldOfferLayout };
  } finally {
    GL.seatMutationInFlight = false;
    flushOptimisticGlobalLayoutUi();
  }
}
