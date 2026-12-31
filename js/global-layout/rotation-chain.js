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
  runTransaction,
  serverTimestamp,
  setDoc
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { GL } from "./state.js";
import { runFirestoreTransactionWithRetry } from "../shared/firestore-transaction-retry.js";
import { globalWaitingDocRef } from "../shared/tournament-waiting-queue.js";
import { findGlobalWaitingEntryRefs, diffGlobalWaitingRows } from "./waiting-entry-refs.js";
import { rebuildWaitingAfterSeatToWait, resolveCanonicalWaitingDocId } from "./fs-waiting-merge.js";
import { seatAlertKind } from "../shared/seat-alert.js";
import { getAttendanceRef, getGlobalSeatDocRef, isEmptyPerson, toMillis } from "./utils.js";
import {
  SEAT_SWAP_SETTLE_MS,
  buildSeatAssignedNotificationWrite,
  buildSeatAssignedTargetUrl,
  buildSeatClearedNotificationWrite,
  resolveSeatNotifyAt
} from "../shared/seat-notification-push.js";
import { seatById, planChainForStaging } from "./rotation-chain-plan.js";

// 예전 import 경로 유지
export { ROTATION_CONFIG_DOC, getRotationConfig, watchRotationChains, stopRotationChainWatch, saveRotationConfig, getBlockedSeatIds, setSeatBlocked, setChainBlocked, chainLetters, nextFreeLetter, mergeSeatIntoChain, removeSeatFromChain, updateRotationConfig, createChain } from "./rotation-chain-config.js";
export { seatLabelText, findActiveChainForSeat, simulateChain, planChainForStaging, describeChainPlan, listChainPreviews, chainPreviewLabelForSeat } from "./rotation-chain-plan.js";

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
            // 서버가 공개 시점(5분)에 "옮겨 갈 예정"인지 확인할 머리 Seat — 옮겨 갈 자리엔 확정(10분) 전까지
            // 앞사람이 앉아 있어, 이게 없으면 서버가 not_on_seat 로 건너뛰고 확정 뒤에야 알림이 나갔다
            chainHeadPath: headRef.path,
            chainForIncomingAt: result.incomingAt,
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
    // 밀리는 사람은 근무 시작 시각(seatedAt)을 그대로 가지고 간다 — 새로 찍으면 노랑·주황이던 시간이
    // 초록 0분으로 돌아가 얼마나 일했는지 안 보였다 (2026-12-26)
    let carry = { name: prevName, uid: String(hd.personUid || "").trim(), email: String(hd.personEmail || "").trim(), seatedAt: toMillis(hd.seatedAt) || now };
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
          seatedAt: carry.seatedAt || now,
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
        : { name: occ, uid: String(d.personUid || "").trim(), email: String(d.personEmail || "").trim(), seatedAt: toMillis(d.seatedAt) || now };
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
  // 밀리는 사람은 직전 Seat 의 착석 시각을 그대로 (확정 쓰기와 같게)
  const seatedAtOf = (sid) =>
    toMillis((GL.globalSeats || []).find((s) => String(s?.seatId || "").trim() === String(sid))?.seatedAt) || now;
  let prevSeatedAt = seatedAtOf(seatId);
  for (const m of plan.moves) {
    const own = seatedAtOf(m.seat.seatId);
    update(m.seat.seatId, { ...settled, seatedAt: prevSeatedAt, person: m.name, personUid: m.uid, personEmail: m.email });
    prevSeatedAt = own;
  }
}
