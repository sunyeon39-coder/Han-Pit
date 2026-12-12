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
 * - 계산 규칙은 서버와 같다: 빈 Seat 에서 멈춤, 따로 교대 예약이 걸린 Seat 과 비상/Break 표시 Seat 에서
 *   멈춤(그 앞 사람이 휴식 — 표시된 Seat 의 딜러는 그대로 둔다).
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
import { runFirestoreTransactionWithRetry } from "../shared/firestore-transaction-retry.js";
import { globalWaitingDocRef } from "../shared/tournament-waiting-queue.js";
import { findGlobalWaitingEntryRefs, diffGlobalWaitingRows } from "./waiting-entry-refs.js";
import { rebuildWaitingAfterSeatToWait, resolveCanonicalWaitingDocId } from "./fs-waiting-merge.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import { seatAlertKind } from "../shared/seat-alert.js";
import { getAttendanceRef, getGlobalSeatDocRef, isEmptyPerson, seatCanvasDigitsOnly, toMillis } from "./utils.js";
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
  return c && typeof c === "object" ? c : { enabled: false, chains: {}, blockedSeats: {} };
}

export function watchRotationChains(tid, onChange) {
  const next = String(tid || "").trim();
  if (unsub && watchTid === next) return stopRotationChainWatch;
  stopRotationChainWatch();
  watchTid = next;
  GL.rotationConfig = { enabled: false, chains: {}, blockedSeats: {} };
  if (!next) return stopRotationChainWatch;
  unsub = onSnapshot(
    configRef(next),
    (snap) => {
      const data = snap.exists() ? snap.data() || {} : {};
      GL.rotationConfig = {
        enabled: data.enabled === true,
        chains: data.chains && typeof data.chains === "object" ? data.chains : {},
        blockedSeats: data.blockedSeats && typeof data.blockedSeats === "object" ? data.blockedSeats : {}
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
    blockedSeats: config.blockedSeats || {},
    updatedAt: Date.now(),
    updatedAtServer: serverTimestamp()
  });
}

/* ---------------- 체인 블락 ----------------
 * 지금 안 쓰는 체인 테이블 — 교대 추천(빈 Seat 채우기 포함)에서 빠지고 밀어내기도 하지 않는다.
 * 쓸 때 블락을 풀면 다시 체인으로 돈다. chains[id].blocked = true */

/** 블락된 Seat ID 들 — 블락된 체인의 Seat + 체인 없이 따로 블락한 Seat (밀어내기 켜짐/꺼짐과 무관) */
export function getBlockedSeatIds() {
  const out = new Set();
  const cfg = getRotationConfig();
  for (const [sid, on] of Object.entries(cfg.blockedSeats || {})) if (on === true) out.add(String(sid).trim());
  for (const ch of Object.values(cfg.chains || {})) {
    if (ch?.blocked !== true) continue;
    for (const sid of ch.seatIds || []) out.add(String(sid || "").trim());
  }
  return out;
}

/** 체인 없는 Seat 하나 블락/해제 */
export async function setSeatBlocked(seatId, on) {
  const sid = String(seatId || "").trim();
  if (!sid) return;
  await updateRotationConfig((cfg) => {
    if (on) cfg.blockedSeats[sid] = true;
    else delete cfg.blockedSeats[sid];
  });
}

export async function setChainBlocked(chainId, on) {
  await updateRotationConfig((cfg) => {
    if (cfg.chains[chainId]) cfg.chains[chainId].blocked = on === true;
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
  // 지운 Seat 은 체인 설정에 남아 있어도 건너뛴다 — 안 그러면 그 자리에서 밀어내기가 조용히 멈춘다
  const live = new Set((GL.globalSeats || []).map((x) => String(x?.seatId || "").trim()).filter(Boolean));
  for (const [chainId, chain] of Object.entries(cfg.chains || {})) {
    if (!chain || chain.enabled === false || chain.blocked === true) continue;
    const ids = (Array.isArray(chain.seatIds) ? chain.seatIds.map((x) => String(x || "").trim()) : []).filter(
      (x) => !live.size || live.has(x)
    );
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
    // 다음 교대 지점(예약 또는 임시 배치)에서 멈춤 — 거기 앞 사람이 휴식
    if (!isEmptyPerson(String(s.incomingPerson || "").trim())) break;
    // 비상/Break 표시 중인 Seat 은 사람이 판단할 자리 — 밀어 넣지 않고 그 앞에서 멈춘다
    if (seatAlertKind(s)) break;
    if (GL.pendingSeatAssignments?.has(String(sid))) break;
    moves.push({ seat: s, ...carry });
    const occ = String(s.person || "").trim();
    carry = isEmptyPerson(occ)
      ? null
      : { name: occ, uid: String(s.personUid || "").trim(), email: String(s.personEmail || "").trim() };
  }
  return { moves, rest: carry };
}

/** 이 Seat 에 교대를 넣으면 체인이 동작하는지 + 그 결과 (임시 배치 미리보기용) */
/**
 * 이 Seat 뒤로 밀 범위 — 같은 체인에 교대가 여러 군데 들어가면 각 교대 지점은 "다음 교대 지점 바로
 * 앞"까지만 민다(그 앞 Seat 딜러가 휴식). 예) 1·2·3·4 에서 1·3 에 교대 → 1→2, 2 휴식 / 3→4, 4 휴식.
 * 다음 교대 지점 = 임시 배치 중이거나 이미 교대 예약(incomingPerson)이 걸린 Seat.
 * 범위를 계획에 잘라서 저장하므로, 서버가 두 교대를 어떤 순서로 확정해도 결과가 같다.
 */
function isInjectionPoint(sid) {
  if (GL.pendingSeatAssignments?.has(sid)) return true;
  const s = seatById(sid);
  if (!s) return false;
  // 비상/Break 표시 Seat 도 체인을 끊는다(그 Seat 과 뒤는 이번 밀어내기에서 빠짐)
  return !isEmptyPerson(String(s.incomingPerson || "").trim()) || Boolean(seatAlertKind(s));
}

export function planChainForStaging(seatId) {
  const found = findActiveChainForSeat(seatId);
  if (!found) return null;
  const after = found.seatIds.slice(found.index + 1);
  const cut = after.findIndex((sid) => isInjectionPoint(sid));
  const successorIds = cut >= 0 ? after.slice(0, cut) : after;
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
export async function recordChainPlanAfterConfirm(seatId, { immediate = false, plan: givenPlan = null } = {}) {
  const tid = String(GL.tournamentId || "").trim();
  const plan = givenPlan || planChainForStaging(seatId);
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
          movers: plan.moves.map((m) => ({ uid: m.uid, name: m.name, toSeatId: String(m.seat.seatId) })),
          // 즉시확인인데 화면 확정이 실패해 서버에 맡긴 경우 — 서버가 확정하며 TV 5분 "지금" 기록(instantChain)을 남긴다
          ...(immediate ? { immediate: true } : {})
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

/* ---------------- 즉시확인: 체인 전체를 지금 바로 확정 ---------------- */

function moverNotificationWrite(tid, uid, seat, now) {
  const eventId = String(seat.currentEventId || seat.mappedEventId || "").trim();
  const boxId = String(seat.boxId || "").trim();
  return {
    ...buildSeatAssignedNotificationWrite(uid, {
      tournamentId: tid,
      eventId,
      boxId,
      seatId: String(seat.seatId || ""),
      seatLabel: String(seat.label ?? seat.no ?? ""),
      targetUrl: buildSeatAssignedTargetUrl(tid, eventId, boxId),
      createdAt: now,
      notifyAt: now,
      seatChanged: true,
      updatedAt: now,
      updatedAtServer: serverTimestamp()
    })
  };
}

/**
 * 즉시확인 — 서버의 1분 주기 확정을 기다리지 않고, 이 화면에서 트랜잭션 한 번으로 체인 전체를 확정한다.
 * (머리 Seat 은 방금 assign 이 교대 예약(incomingPerson)으로 저장해 둔 상태) 규칙은 서버와 같다.
 * 성공하면 true. 실패하면 호출측이 recordChainPlanAfterConfirm(immediate) 로 서버 확정에 맡긴다.
 */
export async function finalizeChainImmediately(seatId, plan) {
  const tid = String(GL.tournamentId || "").trim();
  if (!tid || !plan?.successorIds?.length) return false;
  const head = seatById(seatId);
  const headRef = head ? getGlobalSeatDocRef(head, tid) : null;
  const succ = plan.successorIds
    .map((sid) => {
      const s = seatById(sid);
      const ref = s ? getGlobalSeatDocRef(s, tid) : null;
      return ref ? { sid, ref } : null;
    })
    .filter(Boolean);
  if (!headRef || !succ.length) return false;

  const now = Date.now();
  const notify = [];
  const done = await runFirestoreTransactionWithRetry(db, async (tx) => {
    notify.length = 0;
    const headSnap = await tx.get(headRef);
    if (!headSnap.exists()) return false;
    const hd = headSnap.data() || {};
    const incomingName = String(hd.incomingPerson || "").trim();
    const prevName = String(hd.person || "").trim();
    if (isEmptyPerson(incomingName) || isEmptyPerson(prevName)) return false;
    const succSnaps = await Promise.all(succ.map((x) => tx.get(x.ref)));

    // 서버 finalize 와 같은 규칙으로 이동 계산
    let carry = { name: prevName, uid: String(hd.personUid || "").trim(), email: String(hd.personEmail || "").trim() };
    const seatWrites = [];
    const moved = [];
    for (let i = 0; i < succSnaps.length && carry; i += 1) {
      const snap = succSnaps[i];
      if (!snap.exists()) break;
      const d = snap.data() || {};
      if (!isEmptyPerson(String(d.incomingPerson || "").trim())) break;
      // 서버와 같게 — 비상/Break 표시 Seat 에서 멈춘다(그 사이 표시가 켜졌을 수 있다)
      if (seatAlertKind(d)) break;
      const occ = String(d.person || "").trim();
      const occEmpty = isEmptyPerson(occ);
      const hist = Array.isArray(d.seatHistory) ? d.seatHistory.filter(Boolean) : [];
      if (!occEmpty) {
        hist.push({
          person: occ,
          personUid: String(d.personUid || "").trim(),
          personEmail: String(d.personEmail || "").trim(),
          seatedAt: Number(d.seatedAt) || now,
          leftAt: now,
          reason: "replace"
        });
      }
      seatWrites.push({
        ref: succ[i].ref,
        data: {
          person: carry.name,
          personUid: carry.uid,
          personEmail: carry.email,
          seatedAt: now,
          status: "occupied",
          instantConfirm: true,
          seatHistory: hist.length <= 40 ? hist : hist.slice(hist.length - 40),
          updatedAt: now,
          updatedAtServer: serverTimestamp()
        }
      });
      moved.push({ ...carry, seat: { ...d, seatId: succ[i].sid } });
      carry = occEmpty
        ? null
        : { name: occ, uid: String(d.personUid || "").trim(), email: String(d.personEmail || "").trim() };
    }
    const rest = carry;

    // 서버 finalize 와 같은 규칙 — 휴식으로 갈 사람이 이번에 덮어쓰는 Seat 말고 다른 Seat 에도
    // 앉아 있으면 대기로 보내지 않는다(같은 사람이 앉아 있으면서 대기에도 있는 상태 방지)
    const samePerson = (x, y) =>
      x.uid && y.uid ? x.uid === y.uid : !x.uid && !y.uid && !!x.name && x.name === y.name;
    const touchedSeatIds = new Set([String(seatId), ...succ.map((x) => String(x.sid))]);
    const restHasOtherSeat = rest
      ? moved.some((m) => samePerson(m, rest)) ||
        (GL.globalSeats || []).some(
          (s2) =>
            !touchedSeatIds.has(String(s2?.seatId || "").trim()) &&
            !isEmptyPerson(String(s2?.person || "").trim()) &&
            samePerson({ uid: String(s2.personUid || "").trim(), name: String(s2.person || "").trim() }, rest)
        )
      : false;

    // 휴식으로 가는 사람의 기존 대기 문서(있으면) — 읽기는 쓰기보다 먼저
    let restRows = [];
    let restRefs = [];
    if (rest && !restHasOtherSeat) {
      const canonical = globalWaitingDocRef(db, tid, resolveCanonicalWaitingDocId({ uid: rest.uid, name: rest.name }));
      const found = findGlobalWaitingEntryRefs(db, tid, GL.globalWaiting, rest);
      restRefs = found.some((r) => r.path === canonical.path) ? found : [canonical, ...found];
      const snaps = await Promise.all(restRefs.map((r) => tx.get(r)));
      restRows = snaps.map((sn, i) => (sn.exists() ? { id: restRefs[i].id, ...sn.data() } : null)).filter(Boolean);
    }
    // 휴식으로 가는 사람이 이미 퇴근했으면 대기·출석을 되살리지 않는다(2026-12-12)
    const restAttSnap = rest && !restHasOtherSeat && rest.uid ? await tx.get(getAttendanceRef(db, tid, rest.uid)) : null;
    const restCheckedOut =
      Boolean(restAttSnap?.exists?.()) && String(restAttSnap.data()?.status || "").trim() === "checked_out";

    // ── 쓰기 ──
    const headHist = Array.isArray(hd.seatHistory) ? hd.seatHistory.filter(Boolean) : [];
    headHist.push({
      person: prevName,
      personUid: String(hd.personUid || "").trim(),
      personEmail: String(hd.personEmail || "").trim(),
      seatedAt: Number(hd.seatedAt) || now,
      leftAt: now,
      reason: "replace"
    });
    const incomingUid = String(hd.incomingPersonUid || "").trim();
    const incomingEmail = String(hd.incomingPersonEmail || "").trim();
    tx.set(
      headRef,
      {
        person: incomingName,
        personUid: incomingUid,
        personEmail: incomingEmail,
        seatedAt: now,
        status: "occupied",
        instantConfirm: true,
        incomingPerson: "",
        incomingPersonUid: "",
        incomingPersonEmail: "",
        incomingAt: null,
        rotationChain: deleteField(),
        // TV "다음 교대"에 5분 동안 체인 한 줄("지금")로 보여줄 기록 — at 이 seatedAt 과 같을 때만 유효
        // (tv-mode.js freshInstantChain). 이동 Seat 들엔 instantConfirmAt 을 안 써서 따로 줄이 생기지 않는다.
        instantChain: {
          at: now,
          chainId: String(plan.chainId || ""),
          start: incomingName,
          seatIds: [String(seatId), ...moved.map((m) => String(m.seat?.seatId || ""))].filter(Boolean),
          rest: rest && !restHasOtherSeat ? String(rest.name || "") : ""
        },
        seatHistory: headHist.length <= 40 ? headHist : headHist.slice(headHist.length - 40),
        updatedAt: now,
        updatedAtServer: serverTimestamp()
      },
      { merge: true }
    );
    for (const w of seatWrites) tx.set(w.ref, w.data, { merge: true });

    const attendance = (p, status) =>
      tx.set(
        getAttendanceRef(db, tid, p.uid),
        { uid: p.uid, email: p.email, name: p.name, tournamentId: tid, status, statusChangedAt: now, updatedAt: now, updatedAtServer: serverTimestamp() },
        { merge: true }
      );
    if (incomingUid) attendance({ uid: incomingUid, email: incomingEmail, name: incomingName }, "assigned");
    for (const m of moved) {
      if (!m.uid) continue;
      attendance(m, "assigned");
      notify.push({ uid: m.uid, seat: m.seat });
    }
    if (rest && !restHasOtherSeat && !restCheckedOut) {
      const nextRows = rebuildWaitingAfterSeatToWait(restRows, tid, rest, now, {
        source: "rotation_chain_rest",
        resetJoinedAt: true
      });
      const { toSet, toDelete } = diffGlobalWaitingRows(restRows, nextRows);
      for (const { id, data } of toSet) tx.set(globalWaitingDocRef(db, tid, id), data, { merge: true });
      for (const id of toDelete) tx.delete(globalWaitingDocRef(db, tid, id));
      if (rest.uid) {
        attendance(rest, "waiting");
        tx.set(doc(db, "layout_notifications", rest.uid), buildSeatClearedNotificationWrite({ createdAt: now, updatedAtServer: serverTimestamp() }), { merge: true });
      }
    }
    notify.incomingUid = incomingUid;
    return true;
  });
  if (!done) return false;

  // 알림(푸시)은 확정 뒤에 병렬로 — 이동한 딜러 "[배치 변경] Seat N", 들어간 딜러는 지금 공개
  const jobs = notify.map((n) => setDoc(doc(db, "layout_notifications", n.uid), moverNotificationWrite(tid, n.uid, n.seat, now), { merge: true }));
  if (notify.incomingUid) {
    jobs.push(setDoc(doc(db, "layout_notifications", notify.incomingUid), { notifyAt: now, updatedAt: now }, { merge: true }));
  }
  await Promise.allSettled(jobs);
  return true;
}

/** 즉시확인 낙관적 반영 — 누르는 순간 화면에서 체인 전체가 바로 바뀌게 (실시간 스냅샷이 곧 덮어쓴다) */
export function applyOptimisticChainImmediate(seatId, plan, waiting, now = Date.now()) {
  if (!plan) return;
  const update = (sid, patch) => {
    const idx = (GL.globalSeats || []).findIndex((s) => String(s?.seatId || "").trim() === String(sid));
    if (idx >= 0) GL.globalSeats[idx] = { ...GL.globalSeats[idx], ...patch };
  };
  const settled = { seatedAt: now, status: "occupied", instantConfirm: true, incomingPerson: "", incomingPersonUid: "", incomingPersonEmail: "", incomingAt: null, rotationChain: null };
  update(seatId, {
    ...settled,
    person: String(waiting?.name || "").trim(),
    personUid: String(waiting?.uid || "").trim(),
    personEmail: String(waiting?.email || "").trim()
  });
  for (const m of plan.moves) {
    update(m.seat.seatId, { ...settled, person: m.name, personUid: m.uid, personEmail: m.email });
  }
}

/* ---------------- 체인 글자(A, B, C…) · Seat 합치기(폴더 만들기) ---------------- */

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

/** 체인마다 글자 — 저장된 letter 가 있으면 그것, 없으면 만든 순서대로 남는 글자 */
export function chainLetters(chains = getRotationConfig().chains) {
  const entries = Object.entries(chains || {}).sort(
    (a, b) => Number(a[1]?.createdAt || a[1]?.updatedAt || 0) - Number(b[1]?.createdAt || b[1]?.updatedAt || 0)
  );
  const used = new Set(entries.map(([, c]) => String(c?.letter || "")).filter(Boolean));
  const out = {};
  let i = 0;
  for (const [id, c] of entries) {
    if (c?.letter) {
      out[id] = String(c.letter);
      continue;
    }
    while (i < LETTERS.length && used.has(LETTERS[i])) i += 1;
    out[id] = LETTERS[i] || `${i + 1}`;
    used.add(out[id]);
    i += 1;
  }
  return out;
}

export function nextFreeLetter(chains = {}) {
  const used = new Set(Object.values(chainLetters(chains)));
  for (const ch of LETTERS) if (!used.has(ch)) return ch;
  return `${used.size + 1}`;
}

/**
 * 아이폰 폴더처럼 Seat 를 다른 Seat 위에 놓아 합치기 — draggedSeatId 를 targetSeatId 의 체인 맨 뒤에 붙인다.
 * 대상이 체인에 없으면 [대상, 끌어온 Seat] 새 체인. 끌어온 Seat 가 다른 체인에 있었으면 거기서 빠진다.
 * 기능이 꺼져 있었으면 켠다(합치기 자체가 설정 행위). → { letter, seatIds, enabledNow } 또는 { error }
 */
export async function mergeSeatIntoChain(targetSeatId, draggedSeatId) {
  const target = String(targetSeatId || "").trim();
  const dragged = String(draggedSeatId || "").trim();
  if (!target || !dragged || target === dragged) return { error: "same" };
  const cfg = getRotationConfig();
  const chains = JSON.parse(JSON.stringify(cfg.chains || {}));
  const letters = chainLetters(chains);

  let targetChainId = Object.keys(chains).find((id) => (chains[id].seatIds || []).includes(target)) || "";
  if (targetChainId && (chains[targetChainId].seatIds || []).includes(dragged)) {
    // 같은 체인 안 — 순서 바꾸기: 끌던 Seat 를 대상 Seat 자리로 옮긴다(대상과 그 뒤는 한 칸씩 밀림)
    const ch = chains[targetChainId];
    const ids = (ch.seatIds || []).filter((x) => x !== dragged);
    const origIdx = (ch.seatIds || []).indexOf(dragged);
    let at = ids.indexOf(target);
    if (origIdx >= 0 && origIdx <= (ch.seatIds || []).indexOf(target)) at += 1; // 뒤로 옮길 땐 대상 뒤로
    ids.splice(at, 0, dragged);
    ch.seatIds = ids;
    if (!ch.letter) ch.letter = letters[targetChainId];
    ch.updatedAt = Date.now();
    const bs = { ...(cfg.blockedSeats || {}) };
    await saveRotationConfig({ enabled: cfg.enabled, chains, blockedSeats: bs });
    GL.rotationConfig = { enabled: cfg.enabled, chains, blockedSeats: bs };
    return { letter: ch.letter, seatIds: ch.seatIds, reordered: true };
  }

  // 끌어온 Seat 를 원래 체인에서 뺀다 (2개 미만이 되면 그 체인은 없앤다)
  for (const [id, ch] of Object.entries(chains)) {
    if (id === targetChainId) continue;
    if (!(ch.seatIds || []).includes(dragged)) continue;
    ch.seatIds = ch.seatIds.filter((x) => x !== dragged);
    if (ch.seatIds.length < 2) delete chains[id];
  }

  const now = Date.now();
  if (!targetChainId) {
    targetChainId = `c${now.toString(36)}`;
    const letter = nextFreeLetter(chains);
    chains[targetChainId] = { name: `체인 ${letter}`, letter, seatIds: [target, dragged], enabled: true, createdAt: now, updatedAt: now };
  } else {
    const ch = chains[targetChainId];
    if (!ch.letter) ch.letter = letters[targetChainId];
    ch.seatIds = [...(ch.seatIds || []), dragged];
    ch.updatedAt = now;
  }
  const enabledNow = cfg.enabled !== true;
  // 체인에 들어간 Seat 은 단독 블락에서 뺀다(체인 블락으로 관리)
  const bs = { ...(cfg.blockedSeats || {}) };
  delete bs[dragged];
  delete bs[target];
  await saveRotationConfig({ enabled: true, chains, blockedSeats: bs });
  GL.rotationConfig = { enabled: true, chains, blockedSeats: bs };
  const ch = chains[targetChainId];
  return { letter: ch.letter, seatIds: ch.seatIds, enabledNow };
}

/** 체인에서 Seat 하나 빼기 (2개 미만이 되면 체인 삭제) */
export async function removeSeatFromChain(chainId, seatId) {
  const cfg = getRotationConfig();
  const chains = JSON.parse(JSON.stringify(cfg.chains || {}));
  const ch = chains[chainId];
  if (!ch) return;
  ch.seatIds = (ch.seatIds || []).filter((x) => x !== seatId);
  if (ch.seatIds.length < 2) delete chains[chainId];
  const bs = { ...(cfg.blockedSeats || {}) };
  await saveRotationConfig({ enabled: cfg.enabled, chains, blockedSeats: bs });
  GL.rotationConfig = { enabled: cfg.enabled, chains, blockedSeats: bs };
}

/** 설정 일부만 바꿔 즉시 저장 (설정 창 자동 저장용) — mutate(cfgCopy) 가 고친 값을 저장 */
export async function updateRotationConfig(mutate) {
  const cfg = getRotationConfig();
  const next = {
    enabled: cfg.enabled === true,
    chains: JSON.parse(JSON.stringify(cfg.chains || {})),
    blockedSeats: { ...(cfg.blockedSeats || {}) }
  };
  mutate(next);
  for (const [id, ch] of Object.entries(next.chains)) {
    if (!Array.isArray(ch.seatIds) || ch.seatIds.length < 2) delete next.chains[id];
  }
  GL.rotationConfig = next;
  await saveRotationConfig(next);
  return next;
}

/** 새 체인 만들기 — 이미 다른 체인에 있던 Seat 는 거기서 빠진다 */
export async function createChain(seatIds, name = "") {
  const ids = [...new Set((seatIds || []).map((x) => String(x || "").trim()).filter(Boolean))];
  if (ids.length < 2) throw new Error("need_two");
  let made = null;
  await updateRotationConfig((cfg) => {
    for (const ch of Object.values(cfg.chains)) ch.seatIds = (ch.seatIds || []).filter((x) => !ids.includes(x));
    for (const x of ids) delete cfg.blockedSeats[x];
    const letter = nextFreeLetter(cfg.chains);
    const now = Date.now();
    const id = `c${now.toString(36)}`;
    made = { id, letter, name: String(name || "").trim().slice(0, 40) || `체인 ${letter}`, seatIds: ids, enabled: true, createdAt: now, updatedAt: now };
    cfg.chains[id] = { name: made.name, letter, seatIds: ids, enabled: true, createdAt: now, updatedAt: now };
    cfg.enabled = true;
  });
  return made;
}
