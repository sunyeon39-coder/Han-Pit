/** 전역 좌석 삭제 (앉아 있던 사람 대기 복귀·기록 보관 포함) — fs-seat-crud.js 에서 분리 */
import { buildSeatClearedNotificationWrite } from "../shared/seat-notification-push.js";
import { db } from "../firebase.js";
import {
  deleteDoc,
  doc,
  serverTimestamp,
  setDoc
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { GL } from "./state.js";
import {
  getAttendanceRef,
  getGlobalSeatRowKey,
  getGlobalSeatSeatedAtMs,
  isEmptyPerson,
  listGlobalSeatDocRefsBySeatId,
  normalizeGlobalSeatFromFirestore,
  parseGlobalSeatDocId,
  parseGlobalSeatDocIdParts,
  resolveGlobalSeatFirestoreDoc,
  resolveSeatEventBox
} from "./utils.js";
import { entryFromSeatOccupant } from "./seat-history.js";
import { archiveSeatHistory } from "../shared/seat-history-archive.js";
import { getSeatById } from "./panel-ui.js";
import { syncLayoutProjection } from "./fs-layout-projection.js";
import { pushGlobalUndo } from "./undo-stack.js";
import { flushOptimisticGlobalLayoutUi } from "./optimistic-seat-mutation.js";
import { markGlobalLayoutLocalMutation, markSkipSeatRecovery } from "./layout-mutation-guard.js";

export async function deleteGlobalSeat(seatKey = "", options = {}) {
  const firestoreDocId = String(options.firestoreDocId || "").trim();
  // bulk: 일괄 삭제(bulk-seat-delete.js) — 배치 요약(projection) 동기화는 호출 쪽이 한 번에,
  // 실패는 알림 대신 throw, 화면 갱신·변경 중 플래그도 호출 쪽이 관리
  const bulk = options.bulk === true;
  const projectionOut = options.projectionKeysOut instanceof Set ? options.projectionKeysOut : null;
  let targetSeatId = String(seatKey || "").trim();
  if (!targetSeatId && firestoreDocId) {
    targetSeatId = String(parseGlobalSeatDocIdParts(firestoreDocId)?.seatId || "").trim();
  }
  if (!targetSeatId && !firestoreDocId) return;

  let idx = -1;
  if (firestoreDocId) {
    idx = GL.globalSeats.findIndex(
      (s) => String(s.__firestoreDocId || "").trim() === firestoreDocId
    );
  }
  if (idx < 0 && targetSeatId) {
    idx = GL.globalSeats.findIndex((s) => String(s.seatId || "").trim() === targetSeatId);
  }

  let seat = idx >= 0 ? GL.globalSeats[idx] : getSeatById(targetSeatId);
  if (!seat && firestoreDocId) {
    seat = normalizeGlobalSeatFromFirestore({}, firestoreDocId);
  }
  if (!seat) {
    if (bulk) return;
    alert("삭제할 Seat를 찾을 수 없습니다.");
    return;
  }

  if (!targetSeatId) {
    targetSeatId = String(seat.seatId || parseGlobalSeatDocIdParts(firestoreDocId)?.seatId || "").trim();
  }

  const removedSeat = idx >= 0 ? { ...GL.globalSeats[idx] } : { ...seat };

  markGlobalLayoutLocalMutation();
  markSkipSeatRecovery();

  const docsById = new Map();
  const cachedDocId = String(seat.__firestoreDocId || firestoreDocId || "").trim();
  if (cachedDocId && GL.tournamentId) {
    docsById.set(cachedDocId, {
      ref: doc(db, "tournaments", GL.tournamentId, "global_seats", cachedDocId),
      data: seat,
      docId: cachedDocId
    });
  }

  const resolved = await resolveGlobalSeatFirestoreDoc(seat, GL.tournamentId);
  if (resolved?.ref) {
    docsById.set(resolved.docId, resolved);
  }

  const matched = await listGlobalSeatDocRefsBySeatId(GL.tournamentId, targetSeatId);
  for (const item of matched) {
    if (!docsById.has(item.id)) {
      docsById.set(item.id, {
        ref: item.ref,
        data: item.data || {},
        docId: item.id
      });
    }
  }

  const projectionKeys = new Set();
  const collectProjectionKey = (data = {}, docId = "") => {
    let eventId = String(data.currentEventId || data.mappedEventId || "").trim();
    let boxId = String(data.boxId || "").trim();
    if (!eventId || !boxId) {
      const parsed = parseGlobalSeatDocId(docId, targetSeatId);
      if (parsed) {
        eventId = parsed.eventId;
        boxId = parsed.boxId;
      }
    }
    if (!eventId || !boxId) {
      const fromSeat = resolveSeatEventBox(removedSeat);
      eventId = eventId || fromSeat.eventId;
      boxId = boxId || fromSeat.boxId;
    }
    if (eventId && boxId) projectionKeys.add(`${eventId}\t${boxId}`);
  };

  for (const docInfo of docsById.values()) {
    collectProjectionKey(docInfo.data || {}, docInfo.docId);
  }
  if (!projectionKeys.size) {
    const fromSeat = resolveSeatEventBox(removedSeat);
    if (fromSeat.eventId && fromSeat.boxId) {
      projectionKeys.add(`${fromSeat.eventId}\t${fromSeat.boxId}`);
    }
  }

  // 위의 await(문서 조회) 동안 목록이 바뀌었을 수 있으니(일괄 삭제는 동시에 돈다) 자리를 다시 찾는다
  idx = GL.globalSeats.findIndex(
    (s) =>
      (firestoreDocId && String(s.__firestoreDocId || "").trim() === firestoreDocId) ||
      String(s.seatId || "").trim() === targetSeatId
  );
  if (idx >= 0) GL.globalSeats.splice(idx, 1);
  GL.selectedSeatIds.delete(targetSeatId);
  if (firestoreDocId) GL.selectedSeatIds.delete(firestoreDocId);
  const removedKey = getGlobalSeatRowKey(removedSeat);
  if (removedKey) GL.selectedSeatIds.delete(removedKey);
  if (bulk) {
    for (const key of projectionKeys) projectionOut?.add(key);
  } else {
    GL.seatMutationInFlight = true;
    flushOptimisticGlobalLayoutUi();
  }

  if (!docsById.size) {
    if (bulk) return;
    try {
      for (const key of projectionKeys) {
        const [eventId, boxId] = key.split("\t");
        if (eventId && boxId) await syncLayoutProjection(eventId, boxId);
      }
    } catch (err) {
      console.warn("deleteGlobalSeat projection sync:", err?.code || err);
    } finally {
      GL.seatMutationInFlight = false;
      flushOptimisticGlobalLayoutUi();
    }
    return;
  }

  try {
    const attendanceSyncedUids = new Set();
    for (const docInfo of docsById.values()) {
      const data = docInfo.data || {};
      const archiveEventId =
        String(data.currentEventId || data.mappedEventId || "").trim() ||
        resolveSeatEventBox(removedSeat).eventId;
      const archiveBoxId = String(data.boxId || "").trim() || resolveSeatEventBox(removedSeat).boxId;
      let archiveHistory = Array.isArray(data.seatHistory) && data.seatHistory.length
        ? data.seatHistory
        : Array.isArray(removedSeat.seatHistory)
          ? removedSeat.seatHistory
          : [];
      // 앉은 채로 지우면 그 사람의 마지막 근무 구간도 같이 보관(근무 요약에서 빠지지 않게)
      const occupantSource = !isEmptyPerson(String(data.person || "").trim()) ? data : removedSeat;
      const occupantEntry = entryFromSeatOccupant(
        { ...occupantSource, seatedAt: getGlobalSeatSeatedAtMs(occupantSource) || occupantSource.seatedAt },
        Date.now(),
        "delete"
      );
      // 일괄 삭제는 먼저 비우기(이력 기록)를 하므로, 같은 사람·같은 착석 시각이 이미 있으면 다시 넣지 않는다
      if (
        occupantEntry &&
        !archiveHistory.some(
          (h) =>
            String(h?.person || "").trim() === occupantEntry.person &&
            Math.abs((Number(h?.seatedAt) || 0) - occupantEntry.seatedAt) < 1000
        )
      ) {
        archiveHistory = [...archiveHistory, occupantEntry];
      }
      // 삭제 직전 이력을 라벨 기준 아카이브에 보관(같은 카드/라벨로 재생성 시 복원)
      await archiveSeatHistory(GL.tournamentId, {
        eventId: archiveEventId,
        boxId: archiveBoxId,
        label: data.label ?? removedSeat.label ?? removedSeat.no ?? "",
        seatId: targetSeatId,
        seatHistory: archiveHistory
      });
      await deleteDoc(docInfo.ref);
      pushGlobalUndo({
        kind: "delete_seat",
        seatId: targetSeatId,
        eventId: String(data.currentEventId || data.mappedEventId || "").trim(),
        boxId: String(data.boxId || "").trim(),
        firestoreDocId: String(docInfo.id || "").trim(),
        seatDoc: data
      });

      // Seat 문서 삭제만으로는 출석 문서(dealer_attendance)가 자동으로 갱신되지 않는다.
      // 여기서 바로 갱신하지 않으면 이 아래 markSkipSeatRecovery()로 인해 실시간 스냅샷
      // 기반 복구(recoverRemovedSeatPeopleToWaiting)도 이 삭제 건은 건너뛰게 되어,
      // 실제로는 어느 좌석에도 없는데 "배치중" 상태만 영구히 남는 유령 상태가 생긴다.
      // 교대 확정 대기 중(incomingPerson)이던 사람 — 좌석이 없어졌으니 대기로 돌리고
      // 5분 뒤 공개 예정이던 배치 알림도 취소한다.
      const incomingUid = String(data.incomingPersonUid || "").trim();
      const incomingName = String(data.incomingPerson || "").trim();
      if (incomingUid && !isEmptyPerson(incomingName) && !attendanceSyncedUids.has(incomingUid)) {
        attendanceSyncedUids.add(incomingUid);
        const incomingNow = Date.now();
        void setDoc(
          getAttendanceRef(db, GL.tournamentId, incomingUid),
          {
            uid: incomingUid,
            email: String(data.incomingPersonEmail || "").trim(),
            name: incomingName,
            tournamentId: GL.tournamentId,
            status: "waiting",
            statusChangedAt: incomingNow,
            updatedAt: incomingNow,
            updatedAtServer: serverTimestamp()
          },
          { merge: true }
        ).catch((err) => console.warn("deleteGlobalSeat incoming attendance sync:", err));
        void setDoc(
          doc(db, "layout_notifications", incomingUid),
          buildSeatClearedNotificationWrite({ createdAt: incomingNow, updatedAtServer: serverTimestamp() }),
          { merge: true }
        ).catch((err) => console.warn("deleteGlobalSeat incoming notification sync:", err));
      }

      const occupantUid = String(data.personUid || "").trim();
      const occupantEmail = String(data.personEmail || "").trim();
      const occupantName = String(data.person || "").trim();
      if (occupantUid && !isEmptyPerson(occupantName) && !attendanceSyncedUids.has(occupantUid)) {
        attendanceSyncedUids.add(occupantUid);
        const hasOtherSeat = GL.globalSeats.some((s) => {
          if (isEmptyPerson(String(s.person || "").trim())) return false;
          const sUid = String(s.personUid || "").trim();
          const sEmail = String(s.personEmail || "").trim();
          return (occupantUid && sUid === occupantUid) || (occupantEmail && sEmail === occupantEmail);
        });
        void setDoc(
          getAttendanceRef(db, GL.tournamentId, occupantUid),
          {
            uid: occupantUid,
            email: occupantEmail,
            name: occupantName,
            tournamentId: GL.tournamentId,
            status: hasOtherSeat ? "assigned" : "waiting",
            statusChangedAt: Date.now(),
            updatedAt: Date.now(),
            updatedAtServer: serverTimestamp()
          },
          { merge: true }
        ).catch((err) => console.warn("deleteGlobalSeat attendance sync:", err));
        // 출석만 "대기"로 돌리고 layout_notifications를 안 바꾸면 근무자 화면에
        // 삭제된 좌석의 "내 배치됨" 배지가 계속 남는다.
        if (!hasOtherSeat) {
          void setDoc(
            doc(db, "layout_notifications", occupantUid),
            buildSeatClearedNotificationWrite({ createdAt: Date.now(), updatedAtServer: serverTimestamp() }),
            { merge: true }
          ).catch((err) => console.warn("deleteGlobalSeat notification sync:", err));
        }
      }
    }

    if (!bulk) {
      for (const key of projectionKeys) {
        const [eventId, boxId] = key.split("\t");
        if (eventId && boxId) await syncLayoutProjection(eventId, boxId);
      }
    }
  } catch (err) {
    console.error("deleteGlobalSeat error:", err);
    if (!GL.globalSeats.some((x) => String(x.seatId || "").trim() === targetSeatId)) {
      if (idx >= 0 && idx <= GL.globalSeats.length) GL.globalSeats.splice(idx, 0, removedSeat);
      else GL.globalSeats.push(removedSeat);
    }
    if (bulk) throw err;
    flushOptimisticGlobalLayoutUi();
    if (String(err?.code || "").includes("permission-denied")) {
      alert("좌석 삭제 권한이 없습니다. 운영 권한이 해제된 계정이면 허브에서 권한을 확인해 주세요.");
    } else {
      alert("좌석 삭제에 실패했습니다.");
    }
  } finally {
    if (!bulk) {
      GL.seatMutationInFlight = false;
      flushOptimisticGlobalLayoutUi();
    }
  }
}
