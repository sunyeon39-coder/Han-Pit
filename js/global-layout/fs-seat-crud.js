import {
  buildSeatAssignedNotificationWrite,
  buildSeatAssignedTargetUrl,
  buildSeatClearedNotificationWrite
} from "../shared/seat-notification-push.js";
import { db } from "../firebase.js";
import {
  deleteDoc,
  doc,
  getDoc,
  setDoc,
  serverTimestamp,
  writeBatch
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { GL } from "./state.js";
import {
  buildGlobalSeatDocId,
  getAttendanceRef,
  getProjectionDocId,
  parseGlobalSeatDocId,
  parseGlobalSeatDocIdParts,
  getGlobalSeatRowKey,
  normalizeGlobalSeatFromFirestore,
  resolveSeatEventBox,
  resolveGlobalSeatFirestoreDoc,
  ensureGlobalSeatFirestoreDoc,
  listGlobalSeatDocRefsBySeatId,
  isEmptyPerson,
  getGlobalSeatSeatedAtMs,
  isValidLayoutRouteIdPart,
  isValidSeatLabel,
  looksLikeDisplayTitleNotId,
  makeUid
} from "./utils.js";
import { getCandidateSeatRefsForPerson } from "./seat-candidates.js";
import { entryFromSeatOccupant } from "./seat-history.js";
import { archiveSeatHistory, loadArchivedSeatHistory } from "../shared/seat-history-archive.js";
import {
  getDefaultEventBoxForNewSeat,
  getSeatById,
  refreshGlobalLayoutPcOpsPanel,
  renderSeats
} from "./panel-ui.js";
import {
  resolveTournamentEventCardId,
  syncLayoutProjection,
  ensureLayoutEventShellForGlobalOps,
  validateLayoutEventForGlobalOps
} from "./fs-layout-projection.js";
import {
  fetchEventCardsForSeatEdit,
  resolveEventIdForSave
} from "./tournament-events.js";
import { syncSeatAddEventPickerFromHidden } from "./seat-add-event-picker.js";
import { writePersistedSeatAddForm } from "./seat-add-form-persist.js";
import { pushGlobalUndo } from "./undo-stack.js";
import { flushOptimisticGlobalLayoutUi } from "./optimistic-seat-mutation.js";
import {
  markGlobalLayoutLocalMutation,
  markSkipSeatRecovery
} from "./layout-mutation-guard.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";

/** 멀티 선택된 좌석을 같은 y(가로 일렬) 또는 같은 x(세로 일렬)로 맞춥니다. */
export async function alignSelectedGlobalSeats(axis = "") {
  const ax = String(axis || "").trim();
  if (ax !== "row" && ax !== "col") return;
  if (!canManageGlobalLayoutOps()) return;
  const ids = [...GL.selectedSeatIds];
  if (ids.length < 2) return;

  const seats = ids.map((id) => getSeatById(id)).filter(Boolean);
  if (seats.length < 2) return;

  const isRow = ax === "row";
  let sum = 0;
  for (const s of seats) {
    sum += isRow ? Number(s.y) || 0 : Number(s.x) || 0;
  }
  const aligned = Math.round(sum / seats.length);

  const updates = seats.map((s) => {
    const sid = String(s.seatId || "").trim();
    const x = isRow
      ? (Number.isFinite(Number(s.x)) ? Math.round(Number(s.x)) : 0)
      : aligned;
    const y = isRow
      ? aligned
      : (Number.isFinite(Number(s.y)) ? Math.round(Number(s.y)) : 0);
    return { sid, x, y };
  });

  for (const u of updates) {
    const s = getSeatById(u.sid);
    if (s) {
      s.x = u.x;
      s.y = u.y;
    }
  }
  renderSeats(GL.globalSeats);
  refreshGlobalLayoutPcOpsPanel();

  try {
    await Promise.all(updates.map((u) => saveSeatPosition(u.sid, u.x, u.y)));
  } catch (err) {
    console.error("alignSelectedGlobalSeats error:", err);
    alert("정렬 저장에 실패했습니다.");
  }
}

export async function saveSeatPosition(seatId = "", x = 0, y = 0) {
  const seat = getSeatById(seatId);
  if (!seat) return;
  const eventId = String(seat.currentEventId || seat.mappedEventId || "").trim();
  const boxId = String(seat.boxId || "").trim();
  if (!eventId || !boxId) return;
  const docId = buildGlobalSeatDocId(eventId, boxId, seatId);
  const rx = Math.max(0, Math.round(Number(x) || 0));
  const ry = Math.max(0, Math.round(Number(y) || 0));
  const prevX = seat.x;
  const prevY = seat.y;
  seat.x = rx;
  seat.y = ry;

  try {
    await setDoc(
      doc(db, "tournaments", GL.tournamentId, "global_seats", docId),
      {
        x: rx,
        y: ry,
        updatedAt: Date.now(),
        updatedAtServer: serverTimestamp()
      },
      { merge: true }
    );
  } catch (err) {
    seat.x = prevX;
    seat.y = prevY;
    throw err;
  }
}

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

/** 일괄 삭제 뒤 — 건드린 카드·Box 의 배치 요약을 한 번씩만 다시 맞춘다 */
export async function syncLayoutProjectionKeys(keys) {
  await Promise.all(
    [...keys].map(async (key) => {
      const [eventId, boxId] = String(key).split("\t");
      if (!eventId || !boxId) return;
      try {
        await syncLayoutProjection(eventId, boxId);
      } catch (err) {
        console.warn("bulk projection sync:", err?.code || err);
      }
    })
  );
}

async function clearDuplicatePersonSeatsExcept(
  person = {},
  excludeSeatId = "",
  now = Date.now()
) {
  const refs = getCandidateSeatRefsForPerson(
    db,
    GL.tournamentId,
    GL.globalSeats,
    person,
    excludeSeatId
  );
  const touched = new Set();

  // 후보 좌석들은 서로 다른 문서라 순서를 지킬 이유가 없다 — 순차 await 대신
  // 조회를 한 번에 병렬로 보내 후보 수만큼 늘어나던 왕복 시간을 없앤다.
  const snaps = await Promise.all(
    refs.map(async (ref) => {
      try {
        return { ref, snap: await getDoc(ref) };
      } catch (err) {
        console.warn("clearDuplicatePersonSeatsExcept getDoc:", err);
        return null;
      }
    })
  );

  const sourceUid = String(person.uid || "").trim();
  const sourceEmail = String(person.email || "").trim().toLowerCase();

  const writes = [];
  for (const entry of snaps) {
    if (!entry || !entry.snap.exists()) continue;
    const { ref, snap } = entry;
    const data = snap.data() || {};
    const otherSeatId = String(data.seatId || "").trim();
    const kEvent = String(data.currentEventId || data.mappedEventId || "").trim();
    const kBox = String(data.boxId || "").trim();
    if (kEvent && kBox) touched.add(`${kEvent}__${kBox}`);

    writes.push(
      setDoc(
        ref,
        {
          person: "비어있음",
          personUid: "",
          personEmail: "",
          seatedAt: null,
          status: "empty",
          updatedAt: now,
          updatedAtServer: serverTimestamp()
        },
        { merge: true }
      )
    );

    // 이 후보 좌석이 (uid/email 기준으로) 지금 남겨두는 사람과 "확실히 같은 사람"이면
    // 그 사람의 출석 상태는 이 함수 호출 뒤 applyGlobalSeatRename이 새 좌석 기준으로
    // 갱신하므로 여기서 건드리지 않는다. 반대로 이름만으로 매칭돼 실제로는 다른 사람일
    // 수 있는 경우, 이 좌석 문서의 실제 personUid를 기준으로 그 사람의 출석 상태를
    // "대기"로 되돌려 놓지 않으면 "배치중"인데 실제로는 어떤 좌석에도 없는 유령 상태가 남는다.
    const dataUid = String(data.personUid || "").trim();
    const dataEmail = String(data.personEmail || "").trim().toLowerCase();
    const dataName = String(data.person || "").trim();
    const isConfirmedSamePerson =
      (sourceUid && dataUid && sourceUid === dataUid) ||
      (sourceEmail && dataEmail && sourceEmail === dataEmail);
    if (!isConfirmedSamePerson && dataUid && !isEmptyPerson(dataName)) {
      writes.push(
        setDoc(
          getAttendanceRef(db, GL.tournamentId, dataUid),
          {
            uid: dataUid,
            email: String(data.personEmail || "").trim(),
            name: dataName,
            tournamentId: GL.tournamentId,
            status: "waiting",
            statusChangedAt: now,
            updatedAt: now,
            updatedAtServer: serverTimestamp()
          },
          { merge: true }
        ).catch((err) => console.warn("clearDuplicatePersonSeatsExcept attendance sync:", err))
      );
      // dealer_attendance만 "대기"로 되돌리고 layout_notifications를 안 건드리면
      // index/layout의 "내 배치됨 · Seat n" 배지가 이미 비워진 좌석을 계속 가리킨다.
      writes.push(
        setDoc(
          doc(db, "layout_notifications", dataUid),
          buildSeatClearedNotificationWrite({ createdAt: now, updatedAtServer: serverTimestamp() }),
          { merge: true }
        ).catch((err) => console.warn("clearDuplicatePersonSeatsExcept notification sync:", err))
      );
    }

    if (otherSeatId) {
      const oidx = GL.globalSeats.findIndex(
        (s) => String(s.seatId || "").trim() === otherSeatId
      );
      if (oidx >= 0) {
        GL.globalSeats[oidx] = {
          ...GL.globalSeats[oidx],
          person: "비어있음",
          personUid: "",
          personEmail: "",
          seatedAt: null,
          status: "empty"
        };
      }
    }
  }

  await Promise.all(writes);
  return touched;
}

async function deleteOrphanGlobalSeatDocsForSeatId(seatId = "", keepDocId = "") {
  const keep = String(keepDocId || "").trim();
  const rows = await listGlobalSeatDocRefsBySeatId(GL.tournamentId, seatId);
  await Promise.all(
    rows
      .filter((row) => !(keep && row.id === keep))
      .map((row) =>
        deleteDoc(row.ref).catch((err) => {
          console.error("deleteOrphanGlobalSeatDocsForSeatId error:", err);
        })
      )
  );
}

function seatCardPairDiffers(prevE, prevB, nextE, nextB, eventCards = []) {
  const pe = resolveEventIdForSave(prevE, eventCards) || String(prevE || "").trim();
  const ne = resolveEventIdForSave(nextE, eventCards) || String(nextE || "").trim();
  const pb = String(prevB || "").trim() || "1";
  const nb = String(nextB || "").trim() || "1";
  if (pe !== ne) return true;
  if (pb !== nb) return true;
  if (String(prevE || "").trim() !== String(nextE || "").trim()) return true;
  return false;
}

/** Firestore global_seats 문서 — doc id·seatId 쿼리·로컬 복구 */
async function findGlobalSeatDocRef(seatId = "", eventCards = []) {
  const sid = String(seatId || "").trim();
  if (!sid || !GL.tournamentId) return null;

  const seat = getSeatById(sid);
  const pairs = [];
  if (seat) {
    pairs.push(resolveSeatEventBox(seat));
  }
  for (const s of GL.globalSeats || []) {
    if (String(s.seatId || "").trim() !== sid) continue;
    pairs.push(resolveSeatEventBox(s));
  }

  let resolved =
    (await resolveGlobalSeatFirestoreDoc(seat || { seatId: sid }, GL.tournamentId, pairs)) ||
    (await ensureGlobalSeatFirestoreDoc(seat || { seatId: sid }, GL.tournamentId, pairs));

  if (!resolved?.snap?.exists()) return null;

  const data = resolved.data || {};
  const parsed = parseGlobalSeatDocId(resolved.docId, sid);
  const rawE = String(seat?.currentEventId || seat?.mappedEventId || "").trim();
  const eventId =
    String(data.currentEventId || data.mappedEventId || parsed?.eventId || "").trim() ||
    resolveEventIdForSave(rawE, eventCards) ||
    rawE;
  const boxId = String(data.boxId || parsed?.boxId || "").trim() || "1";

  if (seat && resolved.docId) {
    const idx = GL.globalSeats.findIndex((s) => String(s.seatId || "").trim() === sid);
    if (idx >= 0) {
      GL.globalSeats[idx] = {
        ...GL.globalSeats[idx],
        __firestoreDocId: resolved.docId,
        currentEventId: eventId,
        mappedEventId: eventId,
        boxId
      };
    }
  }

  return {
    ref: resolved.ref,
    snap: resolved.snap,
    eventId,
    boxId
  };
}

/**
 * Seat 라벨·카드 ID(eventId)·Box ID 변경 (모달 등에서 호출)
 * @returns {Promise<{ ok: boolean, shouldOfferLayout?: { eventId: string, boxId: string } | null }>}
 */
export async function applyGlobalSeatRename(
  targetSeatIdIn = "",
  nextLabelIn = "",
  nextEventIdIn = "",
  nextBoxIdIn = ""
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

  // 카드 목록 조회와 이 Seat의 실제 문서 찾기는 서로 결과가 필요 없는 독립적인 읽기다 —
  // 예전엔 순서대로 기다려서(각각 네트워크 왕복 1번씩) 저장 버튼을 누르자마자 그 두 배의
  // 지연이 그대로 느껴졌다. 동시에 보내 왕복 1번 분량으로 줄인다.
  const [eventCards, foundDoc] = await Promise.all([
    fetchEventCardsForSeatEdit().catch((err) => {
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

    await ensureLayoutEventShellForGlobalOps(resolvedNextEventId, nextBoxId);
    if (prevEventId !== resolvedNextEventId || prevBoxId !== nextBoxId) {
      await ensureLayoutEventShellForGlobalOps(prevEventId, prevBoxId);
    }

    const syncPrevParsed =
      parseGlobalSeatDocId(foundDoc.ref.id, targetSeatId) || {
        eventId: prevEventId,
        boxId: prevBoxId
      };

    const oldDocId = foundDoc.ref.id;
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
      const newSnap = await getDoc(newRef);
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
      await deleteOrphanGlobalSeatDocsForSeatId(targetSeatId, newDocId);
    }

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

    if (oldDocId !== newDocId) {
      projectionKeys.add(`${syncPrevParsed.eventId}__${syncPrevParsed.boxId}`);
      projectionKeys.add(`${resolvedNextEventId}__${nextBoxId}`);
    } else {
      projectionKeys.add(`${resolvedNextEventId}__${nextBoxId}`);
    }
    refreshGlobalLayoutPcOpsPanel();
    renderSeats(GL.globalSeats);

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

/**
 * 여러 Seat 를 한 카드(eventId·boxId)로 한 번에 옮긴다 — 「카드 변경 (N)」.
 * Seat 하나씩 applyGlobalSeatRename 을 돌면 Seat 마다 네트워크 왕복이 8~10번이라 느렸다.
 *  1) 화면은 바로 새 카드로 바꿔 보여주고
 *  2) 옛 문서들을 한꺼번에 읽어
 *  3) 새 문서 쓰기 + 옛 문서 지우기 + (앉은 사람) 출석·알림을 batch 로 한 번에 쓴다.
 * 앉은 사람은 그대로(같은 seatId 라 다른 Seat 중복 정리 불필요).
 * @returns {Promise<{ done: string[], failed: string[] }>} seatId 목록
 */
export async function bulkMoveSeatsToCard(seatsIn = [], eventIdIn = "", boxIdIn = "") {
  const eventId = String(eventIdIn || "").trim();
  const boxId = String(boxIdIn || "").trim();
  const done = [];
  const failed = [];
  if (!eventId || !boxId || !GL.tournamentId) return { done, failed: seatsIn.map((x) => String(x?.seatId || "")) };
  if (!isValidLayoutRouteIdPart(eventId) || !isValidLayoutRouteIdPart(boxId)) {
    return { done, failed: seatsIn.map((x) => String(x?.seatId || "")) };
  }
  const tid = GL.tournamentId;
  const now = Date.now();
  // 시작 시점 정보(옛 문서 ID 등) — 아래 화면 반영 전에 떠 둔다
  const items = seatsIn
    .map((s) => {
      const sid = String(s?.seatId || "").trim();
      const live = getSeatById(sid) || s;
      return sid ? { sid, prev: { ...live }, oldDocId: String(live.__firestoreDocId || "").trim() } : null;
    })
    .filter(Boolean);
  const newDocIdOf = (sid) => buildGlobalSeatDocId(eventId, boxId, sid);
  const optimistic = (it) => ({
    currentEventId: eventId,
    mappedEventId: eventId,
    boxId,
    sourceLayoutDocId: getProjectionDocId(eventId, boxId),
    __firestoreDocId: newDocIdOf(it.sid)
  });
  const applyLocal = (list, patchOf) => {
    for (const it of list) {
      const idx = GL.globalSeats.findIndex((x) => String(x.seatId || "").trim() === it.sid);
      if (idx >= 0) GL.globalSeats[idx] = { ...GL.globalSeats[idx], ...patchOf(it) };
    }
  };

  GL.seatMutationInFlight = true;
  markGlobalLayoutLocalMutation();
  markSkipSeatRecovery();
  // 1) 화면 먼저
  applyLocal(items, optimistic);
  flushOptimisticGlobalLayoutUi();
  try {
    // 2) 옛 문서 읽기 (동시에) + 새 카드 배치도 껍데기 준비
    const shellReady = ensureLayoutEventShellForGlobalOps(eventId, boxId).catch((err) =>
      console.warn("bulk card shell:", err?.code || err)
    );
    const labelReady = resolveTournamentEventCardId(eventId).catch(() => eventId);
    await Promise.all(
      items.map(async (it) => {
        try {
          if (it.oldDocId) {
            const ref = doc(db, "tournaments", tid, "global_seats", it.oldDocId);
            const snap = await getDoc(ref);
            if (snap.exists()) {
              it.oldRef = ref;
              it.data = snap.data() || {};
              return;
            }
          }
          const found = await findGlobalSeatDocRef(it.sid, []);
          if (found?.snap?.exists()) {
            it.oldRef = found.ref;
            it.data = found.snap.data() || {};
          }
        } catch (err) {
          console.warn("bulk card read:", it.sid, err?.code || err);
        }
      })
    );
    // findGlobalSeatDocRef 가 옛 카드로 되돌려 놓았을 수 있어 다시 덮는다
    applyLocal(items, optimistic);
    await shellReady;
    const eventCardLabel = await labelReady;

    const ok = items.filter((it) => it.oldRef && it.data);
    items.filter((it) => !it.oldRef || !it.data).forEach((it) => failed.push(it.sid));

    // 3) batch 쓰기 — Seat 하나당 최대 4건(새 문서·옛 문서 삭제·출석·알림), 400건 단위로 끊는다
    const projectionKeys = new Set([`${eventId}\t${boxId}`]);
    let batch = writeBatch(db);
    let ops = 0;
    let chunk = [];
    const commit = async () => {
      if (!ops) return;
      const these = chunk;
      try {
        await batch.commit();
        these.forEach((it) => done.push(it.sid));
      } catch (err) {
        console.error("bulk card batch:", err);
        these.forEach((it) => failed.push(it.sid));
      }
      batch = writeBatch(db);
      ops = 0;
      chunk = [];
    };
    for (const it of ok) {
      const newDocId = newDocIdOf(it.sid);
      const newRef = doc(db, "tournaments", tid, "global_seats", newDocId);
      const parsed = parseGlobalSeatDocId(it.oldRef.id, it.sid);
      const prevE = String(it.data.currentEventId || it.data.mappedEventId || parsed?.eventId || "").trim();
      const prevB = String(it.data.boxId || parsed?.boxId || "").trim();
      if (prevE && prevB) projectionKeys.add(`${prevE}\t${prevB}`);
      const label = String(it.data.label ?? it.prev.label ?? it.prev.no ?? "").trim();
      batch.set(newRef, {
        ...it.data,
        seatId: it.sid,
        mappedEventId: eventId,
        currentEventId: eventId,
        boxId,
        sourceLayoutDocId: getProjectionDocId(eventId, boxId),
        tournamentId: tid,
        updatedAt: now,
        updatedAtServer: serverTimestamp()
      });
      ops += 1;
      if (it.oldRef.id !== newDocId) {
        batch.delete(it.oldRef);
        ops += 1;
      }
      const uid = String(it.data.personUid || "").trim();
      if (uid && !isEmptyPerson(String(it.data.person || "").trim())) {
        batch.set(
          getAttendanceRef(db, tid, uid),
          {
            uid,
            tournamentId: tid,
            currentSeatLabel: label,
            currentEventId: eventId,
            currentBoxId: boxId,
            currentSeatId: it.sid,
            updatedAt: now,
            updatedAtServer: serverTimestamp()
          },
          { merge: true }
        );
        batch.set(
          doc(db, "layout_notifications", uid),
          {
            ...buildSeatAssignedNotificationWrite(uid, {
              tournamentId: tid,
              eventId,
              eventTitle: eventCardLabel,
              boxId,
              seatId: it.sid,
              seatLabel: label,
              targetUrl: buildSeatAssignedTargetUrl(tid, eventId, boxId),
              message: `${eventCardLabel} / Seat ${label} 배치(카드·Box)가 변경되었습니다.`,
              createdAt: now,
              updatedAt: now,
              updatedAtServer: serverTimestamp()
            })
          },
          { merge: true }
        );
        ops += 2;
      }
      chunk.push(it);
      if (ops >= 400) await commit();
    }
    await commit();

    // 실패한 Seat 은 화면을 원래 카드로 되돌린다
    const failedSet = new Set(failed);
    applyLocal(
      items.filter((it) => failedSet.has(it.sid)),
      (it) => ({
        currentEventId: it.prev.currentEventId,
        mappedEventId: it.prev.mappedEventId,
        boxId: it.prev.boxId,
        sourceLayoutDocId: it.prev.sourceLayoutDocId,
        __firestoreDocId: it.prev.__firestoreDocId
      })
    );
    // 다른 화면용 배치 요약은 뒤에서
    void syncLayoutProjectionKeys(projectionKeys);
  } finally {
    GL.seatMutationInFlight = false;
    flushOptimisticGlobalLayoutUi();
  }
  return { done, failed };
}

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
    await ensureLayoutEventShellForGlobalOps(eid, bid);
    const layoutGate = await validateLayoutEventForGlobalOps(eid, bid, {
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
    const restoredHistory = await loadArchivedSeatHistory(GL.tournamentId, {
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

    await syncLayoutProjection(eid, bid);
    sessionStorage.setItem("eventId", eid);
    sessionStorage.setItem("boxId", bid);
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
