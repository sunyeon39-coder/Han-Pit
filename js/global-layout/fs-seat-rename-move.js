/** 전역 좌석 번호 바꾸기·카드(이벤트) 일괄 이동과 그 보조 함수 — fs-seat-crud.js 에서 분리 */
import { buildSeatAssignedNotificationWrite, buildSeatAssignedTargetUrl, buildSeatClearedNotificationWrite } from "../shared/seat-notification-push.js";
import { db } from "../firebase.js";
import {
  deleteDoc,
  doc,
  getDoc,
  serverTimestamp,
  setDoc,
  writeBatch
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { GL } from "./state.js";
import {
  buildGlobalSeatDocId,
  ensureGlobalSeatFirestoreDoc,
  getAttendanceRef,
  getProjectionDocId,
  isEmptyPerson,
  isValidLayoutRouteIdPart,
  isValidSeatLabel,
  listGlobalSeatDocRefsBySeatId,
  looksLikeDisplayTitleNotId,
  parseGlobalSeatDocId,
  resolveGlobalSeatFirestoreDoc,
  resolveSeatEventBox
} from "./utils.js";
import { getCandidateSeatRefsForPerson } from "./seat-candidates.js";
import { getSeatById, refreshGlobalLayoutPcOpsPanel, renderSeats } from "./panel-ui.js";
import { ensureLayoutEventShellForGlobalOps, resolveTournamentEventCardId, syncLayoutProjection } from "./fs-layout-projection.js";
import { fetchEventCardsForSeatEdit, resolveEventIdForSave } from "./tournament-events.js";
import { flushOptimisticGlobalLayoutUi } from "./optimistic-seat-mutation.js";
import { markGlobalLayoutLocalMutation, markSkipSeatRecovery } from "./layout-mutation-guard.js";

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
