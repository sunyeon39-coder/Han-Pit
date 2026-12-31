/**
 * "배치확인" 2중 확인 — admin이 seat을 고르면 즉시 Firestore에 쓰지 않고
 * 이 세션에만 있는 임시 상태로 먼저 보여준다("반전" 표시). "배치확인" 버튼을
 * 눌러야 실제 assignSelectedWaitingToSeat 이 실행돼 좌석에 반영된다.
 * 임시 배치는 이 세션 로컬 상태지만, "누가 어디에 누구를 넣어뒀는지"는
 * remote-staged-seats.js 로 다른 관리자 화면에도 표시된다(동시 배치 실수 방지).
 */
import { GL } from "./state.js";
import { assignSelectedWaitingToSeat } from "./fs-assign-waiting-to-seat.js";
import { applyOptimisticMyWaitingPick, clearMyWaitingPick } from "./waiting-picks.js";
import { waitForSeatMutationIdle } from "./layout-mutation-guard.js";
import { waitForSerializedGlobalWaitingWrites } from "./global-waiting-write-lock.js";
import { scheduleGlobalLayoutResyncAfterBatch } from "./realtime.js";
import { confirmStageAgainstRemote, publishMyStagedSeats } from "./remote-staged-seats.js";
import {
  applyOptimisticChainImmediate,
  describeChainPlan,
  finalizeChainImmediately,
  planChainForStaging,
  recordChainPlanAfterConfirm
} from "./rotation-chain.js";
import { showToast } from "../shared/toast.js";
import { confirmDealerGameForSeat } from "./dealer-games.js";
import { backdateForTest, isTestRevealMode } from "./test-reveal-mode.js";

/** 배치확인 일괄 저장 동시 실행 수 — 너무 크면 같은 문서 충돌·재시도가 늘어난다 */
const BATCH_CONCURRENCY = 6;
import { applyOptimisticAssign, flushOptimisticGlobalLayoutUi } from "./optimistic-seat-mutation.js";
import { isUnassignedSeat, UNASSIGNED_SEAT_MESSAGE } from "./unassigned-seat.js";

export function stagePendingSeatAssignment(seatId, waiting) {
  const sid = String(seatId || "").trim();
  if (!sid || !waiting) return false;
  // 이벤트 미지정(회색) Seat 에는 사람을 앉힐 수 없다
  if (isUnassignedSeat(GL.globalSeats.find((x) => String(x?.seatId || "").trim() === sid))) {
    showToast(UNASSIGNED_SEAT_MESSAGE, { durationMs: 4000 });
    return false;
  }
  // 다른 관리자가 이미 이 Seat / 이 대기자를 임시 배치해 두었으면 먼저 확인
  if (!confirmStageAgainstRemote(sid, waiting)) return false;
  // 게임이 정해진 카드인데 태그가 없는 딜러면 한 번 묻는다
  if (!confirmDealerGameForSeat(sid, waiting)) return false;
  GL.pendingSeatAssignments.set(sid, { waiting, stagedAt: Date.now() });
  // 밀어내기 교대 체인에 걸리는 Seat 이면 누가 어디로 밀리는지 바로 알려 준다
  const chainPlan = planChainForStaging(sid);
  if (chainPlan) showToast(`로테이션: ${describeChainPlan(chainPlan)}`, { durationMs: 5000 });
  GL.selectedWaitingId = "";
  applyOptimisticMyWaitingPick("");
  publishMyStagedSeats();
  return true;
}

export function cancelPendingSeatAssignment(seatId) {
  const sid = String(seatId || "").trim();
  if (!sid) return false;
  const removed = GL.pendingSeatAssignments.delete(sid);
  if (removed) publishMyStagedSeats();
  return removed;
}

export function getPendingSeatAssignment(seatId) {
  return GL.pendingSeatAssignments.get(String(seatId || "").trim()) || null;
}

export function hasPendingSeatAssignments() {
  return GL.pendingSeatAssignments.size > 0;
}

/**
 * 대기 중인 모든 임시 배치를 실제 반영한다.
 * 실패한 항목은 계속 대기 상태로 남겨 admin이 다시 확인/취소할 수 있게 한다.
 *
 * 좌석 배정은 GL.seatMutationInFlight 뮤텍스로 한 번에 하나씩만 처리되므로
 * (동시에 여러 개를 병렬 실행하면 뒤쪽 요청들이 조용히 무시된다) 실제 Firestore
 * 확정은 순서대로 await 한다. 다만 그 순서 때문에 seat이 하나씩 시차를 두고
 * 화면에 반영되는 것처럼 보이지 않도록 두 겹으로 막는다: (1) 화면 반영(낙관적
 * 업데이트)은 여기서 전부 먼저 한 번에 끝내고 한 번만 렌더한다 — 같은 now(seatedAt)를
 * 쓰기 때문에 "현재/다음" 색 전환 타이밍도 전부 동시에 시작된다. (2) 그 뒤 순서대로
 * 실제 저장하는 동안, 좌석 하나가 끝날 때마다 실시간 리스너가 그 좌석만 다시 반영해
 * 한 명씩 뚝뚝 들어오는 것처럼 보이지 않도록 GL.batchSeatMutationDepth로 배치 전체가
 * 끝날 때까지 실시간 반영 자체를 미뤄둔다(realtime.js의 isSeatMutationBusy 참고).
 */
export async function confirmAllPendingSeatAssignments({ immediate = false } = {}) {
  const entries = [...GL.pendingSeatAssignments.entries()];
  const now = Date.now();
  // 밀어내기 교대 체인 머리 Seat — 즉시확인이어도 일반 예약으로 저장한 뒤 체인 계획에서 예약 시각을
  // 앞당긴다(서버가 체인 전체를 한 번에 확정). 낙관적 반영도 예약 형태로 해야 기존 딜러가 대기로
  // 잘못 보이지 않는다.
  // 계획은 낙관적 반영 전에 계산해 둔다(반영 후엔 화면상 좌석이 이미 바뀌어 있다)
  const chainPlans = new Map();
  for (const [sid] of entries) {
    const plan = planChainForStaging(sid);
    if (plan) chainPlans.set(sid, plan);
  }
  const chainHeads = new Set(chainPlans.keys());
  const immediateFor = (sid) => immediate && !chainHeads.has(sid);

  // 실패한 항목의 낙관적 화면 반영을 되돌리기 위한 배치 시작 전 스냅샷.
  // (assignSelectedWaitingToSeat 은 skipOptimistic:true 일 때 자기 롤백을 하지 않으므로
  // 여기서 직접 관리해야 한다.)
  const preBatchSnapshot = entries.length
    ? {
        globalSeats: GL.globalSeats.map((s) => ({ ...s })),
        globalWaiting: [...GL.globalWaiting],
        selectedWaitingId: GL.selectedWaitingId,
        selectedSeatIds: new Set(GL.selectedSeatIds)
      }
    : null;

  for (const [seatId, pending] of entries) {
    const seat = GL.globalSeats.find((s) => String(s?.seatId || "").trim() === seatId);
    if (!seat) continue;
    applyOptimisticAssign({ targetSeatId: seatId, waiting: pending.waiting, seat, now, immediate: immediateFor(seatId) });
    // 즉시확인 + 밀어내기 체인 — 누르는 순간 체인 전체가 화면에서 바로 바뀌게
    if (immediate && chainPlans.has(seatId)) applyOptimisticChainImmediate(seatId, chainPlans.get(seatId), pending.waiting, now);
    // immediate("즉시확인")는 확정을 기다리는 흰색 "배치 대기 중" 표시를 거칠 이유가 없다 —
    // 낙관적 반영이 이미 최종 상태이므로 여기서 바로 지워 그 프레임부터 실제 좌석으로 보이게 한다.
    if (immediate) GL.pendingSeatAssignments.delete(seatId);
  }
  if (entries.length) flushOptimisticGlobalLayoutUi();

  // 실제 저장은 뮤텍스 때문에 좌석마다 순서대로 await 되는데, 그 사이사이 실시간
  // 리스너가 "방금 그 좌석만" 반영하며 화면이 한 명씩 뚝뚝 들어오는 것처럼 보였다.
  // 배치 전체가 끝날 때까지는 실시간 반영을 큐에 재워두고(realtime.js의
  // isSeatMutationBusy), 끝나는 순간 마지막 스냅샷 한 번으로 몰아서 반영되게 한다 —
  // 위에서 이미 낙관적으로 전부 동시에 보여줬으니 그 사이 실시간 갱신은 안 보여도 된다.
  if (entries.length) GL.batchSeatMutationDepth = (GL.batchSeatMutationDepth || 0) + 1;
  const failed = [];
  // 실제 저장 완료를 GL.pendingSeatAssignments에서 그때그때 지우면, "배치확인 (N)"
  // 버튼의 숫자가 저장 끝날 때마다 하나씩 줄어드는 게 그대로 보인다(좌석은 이미
  // 위에서 다 확정된 것처럼 보이는데 숫자만 뒤늦게 뚝뚝 떨어지면 어색하다). 배치 전체가
  // 끝난 뒤 한 번에 지워서 숫자도 좌석과 같은 타이밍에 한 번에 떨어지게 한다.
  const doneSeatIds = new Set();
  // 예전엔 좌석마다 순서대로 저장(트랜잭션 왕복 2~3회 × 인원수)해서 인원이 많으면 한참
  // 걸렸다. 이제 앞선 쓰기를 기다린 뒤 좌석 뮤텍스를 배치 전체 동안 직접 잡고, 각 건은
  // 동시에(최대 BATCH_CONCURRENCY) 보낸다. 건마다 공유 문서(찜 목록·잔여 대기 정리)를
  // 건드리면 서로 충돌해 재시도로 오히려 느려지므로 그 정리는 끝나고 한 번만 한다.
  let ownsSeatMutex = false;
  try {
    if (entries.length) {
      await waitForSerializedGlobalWaitingWrites();
      if (!(await waitForSeatMutationIdle())) {
        for (const [seatId, pending] of entries) {
          failed.push({ seatId, waiting: pending.waiting, err: new Error("seat_mutation_busy") });
        }
      } else {
        GL.seatMutationInFlight = true;
        ownsSeatMutex = true;
        const queue = [...entries];
        const worker = async () => {
          while (queue.length) {
            const [seatId, pending] = queue.shift();
            try {
              // waitingSnapshot — 위 낙관적 반영 루프가 이미 GL.globalWaiting에서 이 사람들을
              // 지웠으므로, 그 지우기 전 스냅샷을 넘겨야 트랜잭션 안에서 실제 대기 문서를
              // 제대로 찾아 지울 수 있다(안 그러면 문서가 안 지워진 채 대기열에 잔상으로 남는다).
              await assignSelectedWaitingToSeat(seatId, pending.waiting, now, {
                skipOptimistic: true,
                immediate: immediateFor(seatId),
                batchParallel: true,
                waitingSnapshot: preBatchSnapshot?.globalWaiting
              });
              doneSeatIds.add(seatId);
              // 테스트 모드: 바로 "교대 5분 전" 상태로 (체인 계획은 앞당긴 시각으로 기록됨)
              if (!immediate && isTestRevealMode()) {
                try {
                  await backdateForTest(seatId);
                } catch (testErr) {
                  console.warn("backdateForTest:", testErr);
                }
              }
              if (chainHeads.has(seatId)) {
                const plan = chainPlans.get(seatId);
                try {
                  // 즉시확인: 서버 1분 주기를 기다리지 않고 지금 트랜잭션 한 번으로 체인 전체 확정.
                  // 실패하면 예약을 앞당겨 서버가 1분 안에 확정하게 한다.
                  let finalized = false;
                  if (immediate) {
                    try {
                      finalized = await finalizeChainImmediately(seatId, plan);
                    } catch (finErr) {
                      console.warn("finalizeChainImmediately:", seatId, finErr);
                    }
                  }
                  if (!finalized) await recordChainPlanAfterConfirm(seatId, { immediate, plan });
                } catch (chainErr) {
                  // 계획 기록이 실패하면 일반 교대(기존 딜러 → 대기)로 확정된다 — 알려만 준다
                  console.error("recordChainPlanAfterConfirm:", seatId, chainErr);
                  showToast("로테이션 계획 저장 실패 — 이 Seat 은 일반 교대로 처리됩니다.", { tone: "warn" });
                }
              }
            } catch (err) {
              const msg = String(err?.message || "").trim();
              if (msg === "same_person_noop") {
                // 네트워크가 잠깐 끊겼다가 재시도되는 등으로, 이 트랜잭션이 실제로는 이미
                // 예전 시도에서 성공해서 이 사람이 이미 그 좌석에 정상 반영된 상태일 수 있다.
                // 이걸 실패로 보고 화면을 배치 전으로 되돌리면 모순이 생기므로 실패로 세지 않는다.
                doneSeatIds.add(seatId);
                continue;
              }
              console.error("confirmAllPendingSeatAssignments:", seatId, err);
              failed.push({ seatId, waiting: pending.waiting, err });
            }
          }
        };
        await Promise.all(
          Array.from({ length: Math.min(BATCH_CONCURRENCY, entries.length) }, () => worker())
        );
      }
    }
  } finally {
    if (ownsSeatMutex) GL.seatMutationInFlight = false;
    for (const seatId of doneSeatIds) GL.pendingSeatAssignments.delete(seatId);
    if (entries.length) GL.batchSeatMutationDepth = Math.max(0, (GL.batchSeatMutationDepth || 0) - 1);
    if (entries.length) publishMyStagedSeats();
  }
  // 건마다 생략했던 공유 문서 정리 — 내 "찜한 대기자" 표시 해제(실패해도 배치엔 영향 없음).
  if (entries.length) void clearMyWaitingPick();

  // 개별 assignSelectedWaitingToSeat 호출은 skipOptimistic일 때 화면 갱신(선택 표시 포함)을
  // 건너뛰므로, 배치 전체가 끝난 지금 한 번만 직접 렌더한다 — 안 그러면 "배치확인 (N)"
  // 숫자·좌석은 위 finally에서 한 번에 정리됐는데 화면이 그걸 반영할 계기가 없다.
  if (entries.length && !failed.length) flushOptimisticGlobalLayoutUi();

  if (failed.length && preBatchSnapshot) {
    // 하나라도 실패하면 배치 시작 전 상태로 되돌린 뒤, 실제로 성공한 항목만 원래
    // 순서대로 다시 낙관적으로 반영한다. 실패 항목은 화면상으로도 Firestore에
    // 실제로 쓰여진 적 없는 배치 전 상태로 남아, "배치확인"을 다시 눌렀을 때
    // 이미 실패한 낙관적 반영을 "밀려난 이전 점유자"로 오인해 그 사람을 대기열에
    // 잘못 복귀시키는 문제를 막는다.
    GL.globalSeats = preBatchSnapshot.globalSeats;
    GL.globalWaiting = preBatchSnapshot.globalWaiting;
    GL.selectedWaitingId = preBatchSnapshot.selectedWaitingId;
    GL.selectedSeatIds = preBatchSnapshot.selectedSeatIds;

    const failedSeatIds = new Set(failed.map((f) => f.seatId));
    for (const [seatId, pending] of entries) {
      if (failedSeatIds.has(seatId)) continue;
      const seat = GL.globalSeats.find((s) => String(s?.seatId || "").trim() === seatId);
      if (!seat) continue;
      applyOptimisticAssign({ targetSeatId: seatId, waiting: pending.waiting, seat, now, immediate: immediateFor(seatId) });
    }
    flushOptimisticGlobalLayoutUi();
  }

  // 새로고침 없이도 대기 목록에 배치된 사람이 남지 않게 서버 기준으로 한 번 더 맞춘다
  if (entries.length) scheduleGlobalLayoutResyncAfterBatch();

  return { confirmedCount: entries.length - failed.length, failed };
}
