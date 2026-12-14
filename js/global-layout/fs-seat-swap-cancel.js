/** 들어오기로 예약된 좌석 교대(스왑) 취소 — fs-assign-waiting-to-seat.js 에서 분리 */
import { buildSeatClearedNotificationWrite } from "../shared/seat-notification-push.js";
import { runFirestoreTransactionWithRetry } from "../shared/firestore-transaction-retry.js";
import { db } from "../firebase.js";
import { doc, serverTimestamp } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { GL } from "./state.js";
import { getAttendanceRef, getGlobalSeatDocRef, isEmptyPerson } from "./utils.js";
import { diffGlobalWaitingRows, findGlobalWaitingEntryRefs } from "./waiting-entry-refs.js";
import { globalWaitingDocRef } from "../shared/tournament-waiting-queue.js";
import { rebuildWaitingAfterSeatToWait, resolveCanonicalWaitingDocId } from "./fs-waiting-merge.js";
import { applyOptimisticCancelIncomingSwap, flushOptimisticGlobalLayoutUi } from "./optimistic-seat-mutation.js";
import { markGlobalLayoutLocalMutation, releaseStuckGlobalLayoutMutationFlags, waitForSeatMutationIdle } from "./layout-mutation-guard.js";
import { logGlobalLayoutAttendance } from "./attendance-log.js";
import { runSerializedGlobalWaitingWrite } from "./global-waiting-write-lock.js";

/**
 * 교대 확정 대기 중(seat.incomingPerson)인 새 사람을 취소하고 대기로 되돌린다.
 * 실제 occupant(seat.person)는 애초에 안 바뀌었으므로 그대로 둔다 — 10분 자동 확정
 * (finalizeIncomingSeatSwaps 서버 스케줄러) 전에 문제를 발견했을 때 쓰는 경로.
 */
export async function cancelIncomingSeatSwap(seatId = "") {
  releaseStuckGlobalLayoutMutationFlags();
  const targetSeatId = String(seatId || "").trim();
  if (!targetSeatId) return;
  if (!(await waitForSeatMutationIdle())) throw new Error("seat_mutation_busy");

  const seat = GL.globalSeats.find((s) => String(s.seatId || "").trim() === targetSeatId);
  if (!seat) return;
  if (isEmptyPerson(String(seat.incomingPerson || "").trim())) return;

  const seatRef = getGlobalSeatDocRef(seat, GL.tournamentId);
  if (!seatRef) return;

  const rollbackOptimistic = applyOptimisticCancelIncomingSwap({ targetSeatId, seat });
  flushOptimisticGlobalLayoutUi();
  markGlobalLayoutLocalMutation();

  const now = Date.now();
  let cancelLogMeta = null;
  GL.seatMutationInFlight = true;
  try {
    await runSerializedGlobalWaitingWrite(() => runFirestoreTransactionWithRetry(db, async (tx) => {
      const seatSnap = await tx.get(seatRef);
      if (!seatSnap?.exists()) throw new Error("seat_not_found");
      const seatData = seatSnap.data() || {};
      const incomingUid = String(seatData.incomingPersonUid || "").trim();
      const incomingEmail = String(seatData.incomingPersonEmail || "").trim();
      const incomingName = String(seatData.incomingPerson || "").trim();
      const cancelledIncomingAt = Number(seatData.incomingAt) || 0;
      if (isEmptyPerson(incomingName)) return;

      const canonicalIncomingRef = globalWaitingDocRef(
        db,
        GL.tournamentId,
        resolveCanonicalWaitingDocId({ uid: incomingUid, name: incomingName })
      );
      const searchedIncomingRefs = findGlobalWaitingEntryRefs(db, GL.tournamentId, GL.globalWaiting, {
        uid: incomingUid,
        email: incomingEmail,
        name: incomingName
      });
      const incomingWaitingRefs = searchedIncomingRefs.some((r) => r.path === canonicalIncomingRef.path)
        ? searchedIncomingRefs
        : [canonicalIncomingRef, ...searchedIncomingRefs];
      const incomingWaitingSnaps = await Promise.all(incomingWaitingRefs.map((r) => tx.get(r)));
      const incomingExistingRows = incomingWaitingSnaps
        .map((s, i) => (s.exists() ? { id: incomingWaitingRefs[i].id, ...s.data() } : null))
        .filter(Boolean);
      const restoredRow = rebuildWaitingAfterSeatToWait(
        incomingExistingRows,
        GL.tournamentId,
        { uid: incomingUid, email: incomingEmail, name: incomingName },
        now,
        {
          source: "incoming_swap_cancelled",
          resetJoinedAt: true,
          // 0~5분 사이 취소된 배치확인이면 이 시각을 이어받아, 다른 좌석에 다시
          // 배치확인될 때 타이머가 새로 시작되지 않고 원래 시점부터 이어지게 한다.
          carryOverConfirmAt: cancelledIncomingAt > 0 ? cancelledIncomingAt : null
        }
      )[0];
      const { toSet, toDelete } = diffGlobalWaitingRows(
        incomingExistingRows,
        restoredRow ? [restoredRow] : []
      );
      for (const { id, data } of toSet) {
        tx.set(globalWaitingDocRef(db, GL.tournamentId, id), data, { merge: true });
      }
      for (const id of toDelete) {
        tx.delete(globalWaitingDocRef(db, GL.tournamentId, id));
      }

      tx.set(
        seatRef,
        {
          incomingPerson: "",
          incomingPersonUid: "",
          incomingPersonEmail: "",
          incomingAt: null,
          updatedAt: now,
          updatedAtServer: serverTimestamp()
        },
        { merge: true }
      );

      if (incomingUid) {
        tx.set(
          getAttendanceRef(db, GL.tournamentId, incomingUid),
          {
            uid: incomingUid,
            email: incomingEmail,
            name: incomingName,
            tournamentId: GL.tournamentId,
            status: "waiting",
            statusChangedAt: now,
            updatedAt: now,
            updatedAtServer: serverTimestamp()
          },
          { merge: true }
        );
        // 5분 공개 알림 취소 + "내 배치됨" 배지 해제 — acknowledged만 켜면 type이
        // seat_assigned로 남아 근무자 화면엔 취소된 좌석이 배치된 것처럼 계속 보인다.
        tx.set(
          doc(db, "layout_notifications", incomingUid),
          buildSeatClearedNotificationWrite({ createdAt: now, updatedAtServer: serverTimestamp() }),
          { merge: true }
        );
      }

      cancelLogMeta = { uid: incomingUid, nickname: incomingName };
    }));
  } catch (err) {
    rollbackOptimistic();
    flushOptimisticGlobalLayoutUi();
    throw err;
  } finally {
    GL.seatMutationInFlight = false;
  }

  // 밀어내기 교대 계획이 있었으면 지우고, 미리 "이동" 알림을 받은 딜러들 알림을 원래 자리로
  if (seat?.rotationChain) {
    try {
      const { clearChainPlanOnCancel } = await import("./rotation-chain.js");
      await clearChainPlanOnCancel(seat);
    } catch (err) {
      console.warn("clearChainPlanOnCancel:", err);
    }
  }

  if (cancelLogMeta) {
    logGlobalLayoutAttendance({
      uid: cancelLogMeta.uid,
      nickname: cancelLogMeta.nickname,
      action: "waiting",
      detail: "교대 확정 대기 취소"
    });
  }

  flushOptimisticGlobalLayoutUi();
}
