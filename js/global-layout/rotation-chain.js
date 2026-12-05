/**
 * 밀어내기 교대 (로테이션 체인)
 *
 * 관리자가 Seat 순서(체인)를 정해 두면, 체인 안의 Seat 에 교대를 넣을 때 그 Seat 의 기존 딜러가
 * 대기로 가지 않고 다음 Seat 로, 그 Seat 딜러는 그다음으로… 밀리고, 체인 끝(브레이크)에서 밀려난
 * 딜러만 대기(휴식)로 간다. 빈 Seat 를 만나면 거기서 멈춘다. 설정을 켜야만 동작한다.
 *
 * - 설정: tournaments/{tid}/global_waiting_meta/rotationChains
 *     { enabled, chains: { <id>: { name, seatIds: [..순서..], enabled, updatedAt } }, updatedAt }
 * - 배치확인 후 머리 Seat 문서에 rotationChain(뒤로 밀릴 Seat 경로 순서 + 이 예약 식별값)을 남긴다.
 *   실제 이동은 10분 뒤 서버(functions finalizeIncomingSeatSwaps)가 체인 전체를 한 트랜잭션으로 처리한다.
 *   (즉시확인은 예약 시각을 10분 앞당겨 다음 1분 주기에 바로 확정되게 한다)
 * - 이동하는 딜러에게는 배치확인 때 "[배치 변경] Seat N" 알림을 공개 시점(5분)에 맞춰 미리 보낸다.
 * - 계산 규칙은 서버와 같다: 빈 Seat 에서 멈춤, 따로 교대 예약이 걸린 Seat 에서 멈춤(그 앞 사람이 휴식).
 */
import { db } from "../firebase.js";
import {
  doc,
  deleteField,
  onSnapshot,
  runTransaction,
  serverTimestamp,
  setDoc
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { GL } from "./state.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import { getGlobalSeatDocRef, isEmptyPerson, seatCanvasDigitsOnly, toMillis } from "./utils.js";
import {
  SEAT_SWAP_SETTLE_MS,
  buildSeatAssignedNotificationWrite,
  buildSeatAssignedTargetUrl,
  buildSeatClearedNotificationWrite,
  resolveSeatNotifyAt
} from "../shared/seat-notification-push.js";

export const ROTATION_CONFIG_DOC = "rotationChains";

function configRef(tid) {
  return doc(db, "tournaments", String(tid || "").trim(), "global_waiting_meta", ROTATION_CONFIG_DOC);
}

/* ---------------- 설정 구독 ---------------- */

let unsub = null;
let watchTid = "";

export function getRotationConfig() {
  const c = GL.rotationConfig;
  return c && typeof c === "object" ? c : { enabled: false, chains: {} };
}

export function watchRotationChains(tid, onChange) {
  const next = String(tid || "").trim();
  if (unsub && watchTid === next) return stopRotationChainWatch;
  stopRotationChainWatch();
  watchTid = next;
  GL.rotationConfig = { enabled: false, chains: {} };
  if (!next) return stopRotationChainWatch;
  unsub = onSnapshot(
    configRef(next),
    (snap) => {
      const data = snap.exists() ? snap.data() || {} : {};
      GL.rotationConfig = {
        enabled: data.enabled === true,
        chains: data.chains && typeof data.chains === "object" ? data.chains : {}
      };
      onChange?.();
    },
    (err) => console.warn("rotation chain watch:", err?.code || err)
  );
  return stopRotationChainWatch;
}

export function stopRotationChainWatch() {
  if (unsub) unsub();
  unsub = null;
  watchTid = "";
}

export async function saveRotationConfig(config) {
  const tid = String(GL.tournamentId || "").trim();
  if (!tid || !canManageGlobalLayoutOps()) throw new Error("not_allowed");
  await setDoc(configRef(tid), {
    enabled: config.enabled === true,
    chains: config.chains || {},
    updatedAt: Date.now(),
    updatedAtServer: serverTimestamp()
  });
}

/* ---------------- 체인 계산 ---------------- */

function seatById(seatId, seats = GL.globalSeats) {
  const sid = String(seatId || "").trim();
  return (seats || []).find((s) => String(s?.seatId || "").trim() === sid) || null;
}

export function seatLabelText(s) {
  return `SEAT ${seatCanvasDigitsOnly(s?.label, s?.no)}`;
}

/** 켜져 있는 체인 중 이 Seat 가 들어 있는 것 — { chainId, chain, index } */
export function findActiveChainForSeat(seatId) {
  const cfg = getRotationConfig();
  if (!cfg.enabled) return null;
  const sid = String(seatId || "").trim();
  for (const [chainId, chain] of Object.entries(cfg.chains || {})) {
    if (!chain || chain.enabled === false) continue;
    const ids = Array.isArray(chain.seatIds) ? chain.seatIds.map((x) => String(x || "").trim()) : [];
    const index = ids.indexOf(sid);
    if (index >= 0) return { chainId, chain, index, seatIds: ids };
  }
  return null;
}

/**
 * headSeatId 의 현재 점유자부터 successorIds 순서로 밀었을 때의 결과 (서버와 같은 규칙).
 * → { moves: [{ seat, name, uid, email }], rest: { name, uid, email } | null }
 */
export function simulateChain(headSeatId, successorIds = [], seats = GL.globalSeats) {
  const head = seatById(headSeatId, seats);
  const headName = String(head?.person || "").trim();
  if (!head || isEmptyPerson(headName)) return { moves: [], rest: null };
  let carry = { name: headName, uid: String(head.personUid || "").trim(), email: String(head.personEmail || "").trim() };
  const moves = [];
  for (const sid of successorIds) {
    if (!carry) break;
    const s = seatById(sid, seats);
    if (!s) break;
    if (!isEmptyPerson(String(s.incomingPerson || "").trim())) break;
    moves.push({ seat: s, ...carry });
    const occ = String(s.person || "").trim();
    carry = isEmptyPerson(occ)
      ? null
      : { name: occ, uid: String(s.personUid || "").trim(), email: String(s.personEmail || "").trim() };
  }
  return { moves, rest: carry };
}

/** 이 Seat 에 교대를 넣으면 체인이 동작하는지 + 그 결과 (임시 배치 미리보기용) */
export function planChainForStaging(seatId) {
  const found = findActiveChainForSeat(seatId);
  if (!found) return null;
  const successorIds = found.seatIds.slice(found.index + 1);
  if (!successorIds.length) return null;
  const head = seatById(seatId);
  if (!head || isEmptyPerson(String(head.person || "").trim())) return null; // 빈 Seat 은 밀 사람이 없다
  const sim = simulateChain(seatId, successorIds);
  if (!sim.moves.length) return null;
  return { chainId: found.chainId, chainName: String(found.chain.name || ""), successorIds, ...sim };
}

export function describeChainPlan(plan) {
  if (!plan) return "";
  const parts = plan.moves.map((m) => `${m.name}→${seatLabelText(m.seat)}`);
  if (plan.rest) parts.push(`${plan.rest.name} 휴식`);
  return parts.join(", ");
}

/** 확정 대기 중인(배치확인 끝난) 체인 계획이 유효한지 */
function activePlanSuccessors(seat) {
  const rc = seat?.rotationChain;
  if (!rc || typeof rc !== "object" || !Array.isArray(rc.seats)) return null;
  const incomingName = String(seat.incomingPerson || "").trim();
  if (isEmptyPerson(incomingName)) return null;
  if (String(rc.forIncomingName || "").trim() !== incomingName) return null;
  if (Number(rc.forIncomingAt || 0) !== toMillis(seat.incomingAt)) return null;
  return rc.seats.map((x) => String(x?.seatId || "").trim()).filter(Boolean);
}

/**
 * 화면 표시용 — 지금 예정된 체인 이동 전부 (임시 배치 + 배치확인 후 확정 대기).
 * → [{ headSeatId, kind: "pending"|"planned", incomingAt, moves, rest }]
 */
export function listChainPreviews({ includePending = true } = {}) {
  const out = [];
  const seats = GL.globalSeats || [];
  for (const s of seats) {
    const succ = activePlanSuccessors(s);
    if (!succ?.length) continue;
    const sim = simulateChain(s.seatId, succ, seats);
    if (!sim.moves.length) continue;
    out.push({ headSeatId: String(s.seatId), kind: "planned", incomingAt: toMillis(s.incomingAt), ...sim });
  }
  if (includePending && GL.pendingSeatAssignments?.size) {
    for (const [sid] of GL.pendingSeatAssignments.entries()) {
      const plan = planChainForStaging(sid);
      if (plan) out.push({ headSeatId: sid, kind: "pending", incomingAt: 0, moves: plan.moves, rest: plan.rest });
    }
  }
  return out;
}

/** 이 Seat 에 붙일 미리보기 라벨 — "← 홍길동" (+ " · 김철수 휴식") */
export function chainPreviewLabelForSeat(seatId, previews = null) {
  const sid = String(seatId || "").trim();
  for (const p of previews || listChainPreviews()) {
    const idx = p.moves.findIndex((m) => String(m.seat?.seatId || "") === sid);
    if (idx < 0) continue;
    const isLast = idx === p.moves.length - 1;
    const restTxt = isLast && p.rest ? ` · ${p.rest.name} 휴식` : "";
    return { text: `← ${p.moves[idx].name}${restTxt}`, kind: p.kind };
  }
  return null;
}

/* ---------------- 배치확인 후 계획 기록 ---------------- */

/**
 * 배치확인(assign)이 끝난 머리 Seat 에 체인 계획을 남기고, 이동할 딜러들에게 미리 알린다.
 * immediate(즉시확인)면 예약 시각을 10분 앞당겨 서버가 다음 주기(1분 안)에 확정하게 한다.
 */
export async function recordChainPlanAfterConfirm(seatId, { immediate = false } = {}) {
  const tid = String(GL.tournamentId || "").trim();
  const plan = planChainForStaging(seatId);
  if (!tid || !plan) return null;
  const head = seatById(seatId);
  const headRef = head ? getGlobalSeatDocRef(head, tid) : null;
  if (!headRef) return null;

  const successorDefs = plan.successorIds
    .map((sid) => {
      const s = seatById(sid);
      const ref = s ? getGlobalSeatDocRef(s, tid) : null;
      return ref ? { seatId: sid, path: ref.path, label: String(s.label ?? s.no ?? "") } : null;
    })
    .filter(Boolean);
  if (!successorDefs.length) return null;

  const now = Date.now();
  const result = await runTransaction(db, async (tx) => {
    const snap = await tx.get(headRef);
    if (!snap.exists()) return null;
    const d = snap.data() || {};
    const incomingName = String(d.incomingPerson || "").trim();
    if (isEmptyPerson(incomingName)) return null; // 교대 예약이 아니다(빈 Seat 배치 등)
    let incomingAt = Number(d.incomingAt) || now;
    if (immediate) incomingAt = now - SEAT_SWAP_SETTLE_MS - 1000;
    tx.set(
      headRef,
      {
        ...(immediate ? { incomingAt } : {}),
        rotationChain: {
          chainId: plan.chainId,
          seats: successorDefs,
          forIncomingAt: incomingAt,
          forIncomingName: incomingName,
          plannedAt: now,
          movers: plan.moves.map((m) => ({ uid: m.uid, name: m.name, toSeatId: String(m.seat.seatId) }))
        },
        updatedAt: now,
        updatedAtServer: serverTimestamp()
      },
      { merge: true }
    );
    return { incomingAt, incomingUid: String(d.incomingPersonUid || "").trim() };
  });
  if (!result) return null;

  // 이동할 딜러에게 "[배치 변경]" 알림 — 일반 교대와 같은 공개 시점(5분, 즉시확인은 지금)
  const notifyAt = immediate ? now : resolveSeatNotifyAt(result.incomingAt, now, false);
  const writes = plan.moves
    .filter((m) => m.uid)
    .map((m) => {
      const s = m.seat;
      const eventId = String(s.currentEventId || s.mappedEventId || "").trim();
      const boxId = String(s.boxId || "").trim();
      return setDoc(
        doc(db, "layout_notifications", m.uid),
        {
          ...buildSeatAssignedNotificationWrite(m.uid, {
            tournamentId: tid,
            eventId,
            boxId,
            seatId: String(s.seatId),
            seatLabel: String(s.label ?? s.no ?? ""),
            targetUrl: buildSeatAssignedTargetUrl(tid, eventId, boxId),
            createdAt: now,
            notifyAt,
            seatChanged: true,
            updatedAt: now,
            updatedAtServer: serverTimestamp()
          })
        },
        { merge: true }
      );
    });
  // 즉시확인: 들어가는 사람 알림도 지금 공개
  if (immediate && result.incomingUid) {
    writes.push(
      setDoc(doc(db, "layout_notifications", result.incomingUid), { notifyAt: now, updatedAt: now }, { merge: true })
    );
  }
  await Promise.allSettled(writes);
  return plan;
}

/**
 * 교대 예약 취소 시 — 체인 계획을 지우고, 미리 "이동" 알림을 받은 딜러들의 알림을 지금 자리로 되돌린다.
 * (cancelIncomingSeatSwap 이 머리 Seat 의 incoming 을 지운 뒤 호출)
 */
export async function clearChainPlanOnCancel(seat) {
  const rc = seat?.rotationChain;
  const tid = String(GL.tournamentId || "").trim();
  if (!rc || typeof rc !== "object" || !tid) return;
  const ref = getGlobalSeatDocRef(seat, tid);
  const now = Date.now();
  const jobs = [];
  if (ref) jobs.push(setDoc(ref, { rotationChain: deleteField(), updatedAt: now }, { merge: true }));
  for (const m of Array.isArray(rc.movers) ? rc.movers : []) {
    const uid = String(m?.uid || "").trim();
    if (!uid) continue;
    const cur = (GL.globalSeats || []).find((s) => String(s?.personUid || "").trim() === uid);
    if (cur) {
      const eventId = String(cur.currentEventId || cur.mappedEventId || "").trim();
      const boxId = String(cur.boxId || "").trim();
      jobs.push(
        setDoc(
          doc(db, "layout_notifications", uid),
          {
            ...buildSeatAssignedNotificationWrite(uid, {
              tournamentId: tid,
              eventId,
              boxId,
              seatId: String(cur.seatId),
              seatLabel: String(cur.label ?? cur.no ?? ""),
              targetUrl: buildSeatAssignedTargetUrl(tid, eventId, boxId),
              createdAt: now,
              notifyAt: now,
              updatedAt: now
            }),
            // 자리 그대로 — 배지만 되돌리고 다시 울리지 않는다
            acknowledged: true,
            acknowledgedAt: now
          },
          { merge: true }
        )
      );
    } else {
      jobs.push(setDoc(doc(db, "layout_notifications", uid), buildSeatClearedNotificationWrite({ createdAt: now }), { merge: true }));
    }
  }
  await Promise.allSettled(jobs);
}
