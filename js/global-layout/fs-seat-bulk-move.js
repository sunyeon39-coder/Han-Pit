/** 여러 Seat 을 다른 카드(이벤트)·Box 로 한 번에 옮기기 (fs-seat-rename-move.js 에서 분리) */
import { buildSeatAssignedNotificationWrite, buildSeatAssignedTargetUrl } from "../shared/seat-notification-push.js";
import { db } from "../firebase.js";
import {
  doc,
  getDoc,
  serverTimestamp,
  writeBatch
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { GL } from "./state.js";
import {
  buildGlobalSeatDocId,
  getAttendanceRef,
  getProjectionDocId,
  isEmptyPerson,
  isValidLayoutRouteIdPart,
  parseGlobalSeatDocId
} from "./utils.js";
import { getSeatById } from "./panel-ui.js";
import { ensureLayoutEventShellForGlobalOps, resolveTournamentEventCardId } from "./fs-layout-projection.js";
import { flushOptimisticGlobalLayoutUi } from "./optimistic-seat-mutation.js";
import { markGlobalLayoutLocalMutation, markSkipSeatRecovery } from "./layout-mutation-guard.js";
import { syncLayoutProjectionKeys, findGlobalSeatDocRef } from "./fs-seat-rename-helpers.js";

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
