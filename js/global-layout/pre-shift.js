/**
 * "근무 전" — 2026-12-12부터 출근하기를 누르면 "근무 전"으로 들어온다(global-waiting-checkin.js).
 * 관리자가 "근무 시작"을 누르면 대기 맨 뒤에 들어가고, 대기 중인 사람을 다시 "근무 전으로" 뺄 수도 있다.
 * (BLOCK 과는 별개 — BLOCK 은 다른 용도)
 *
 * 데이터: global_waiting 행의 preShift:true / preShiftAt. 출퇴근(dealer_attendance) 상태는 그대로
 * "waiting" 이라 인건비·딜러 출퇴근 화면은 바뀌지 않는다. 같은 사람의 행이 여러 개면 모두에 표시한다
 * (중복 정리 때 표시가 빠지지 않게). 대기 목록에서 빼는 건 tournament-waiting-queue.js
 * buildTournamentWaitingDisplayList, "근무 전" 목록은 buildTournamentPreShiftList.
 */
import { db } from "../firebase.js";
import { GL } from "./state.js";
import { globalWaitingDocRef } from "../shared/tournament-waiting-queue.js";
import { findGlobalWaitingEntryRefs } from "./waiting-entry-refs.js";
import { resolveCanonicalWaitingDocId, waitingRowMatchesPerson } from "./fs-waiting-merge.js";
import { runFirestoreTransactionWithRetry } from "../shared/firestore-transaction-retry.js";
import { runSerializedGlobalWaitingWrite } from "./global-waiting-write-lock.js";
import { markGlobalLayoutLocalMutation } from "./layout-mutation-guard.js";
import { replaceGlobalWaitingLocal, getWaitingJoinMs } from "./waiting.js";
import { invalidateWaitingPanelFingerprint } from "./panel-ui.js";
import { flushOptimisticGlobalLayoutUi } from "./optimistic-seat-mutation.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import { showToast } from "../shared/toast.js";

function personOf(row = {}) {
  return {
    id: String(row.id || "").trim(),
    uid: String(row.uid || "").trim(),
    email: String(row.email || "").trim(),
    name: String(row.name || row.nickname || "").trim(),
    joinMs: getWaitingJoinMs(row) || 0
  };
}

function patchFor(on, now) {
  return on
    ? { preShift: true, preShiftAt: now, updatedAt: now }
    // 근무시작 — 대기 순서는 지금부터(맨 뒤). 출근해서 기다린 시간으로 앞에 끼어들지 않게.
    : { preShift: false, preShiftAt: null, joinedAt: now, updatedAt: now };
}

function applyLocal(people, on, now) {
  const tid = String(GL.tournamentId || "").trim();
  const rows = [...(GL.globalWaiting || [])];
  for (const p of people) {
    let hit = false;
    for (let i = 0; i < rows.length; i += 1) {
      if (!waitingRowMatchesPerson(rows[i], tid, p)) continue;
      rows[i] = { ...rows[i], ...patchFor(on, now) };
      hit = true;
    }
    if (!hit && on) {
      rows.push({
        id: resolveCanonicalWaitingDocId(p),
        uid: p.uid,
        email: p.email,
        name: p.name,
        tournamentId: tid,
        joinedAt: p.joinMs || now,
        createdAt: now,
        source: "pre_shift",
        ...patchFor(true, now)
      });
    }
  }
  replaceGlobalWaitingLocal(rows);
  invalidateWaitingPanelFingerprint();
  flushOptimisticGlobalLayoutUi();
}

async function saveOne(p, on, now) {
  const tid = String(GL.tournamentId || "").trim();
  const canonical = globalWaitingDocRef(db, tid, resolveCanonicalWaitingDocId(p));
  const found = findGlobalWaitingEntryRefs(db, tid, GL.globalWaiting, p);
  const refs = found.some((r) => r.path === canonical.path) ? found : [canonical, ...found];
  await runSerializedGlobalWaitingWrite(() =>
    runFirestoreTransactionWithRetry(
      db,
      async (tx) => {
        const snaps = await Promise.all(refs.map((r) => tx.get(r)));
        const existing = refs.filter((_, i) => snaps[i].exists());
        if (!existing.length) {
          if (!on) return; // 근무시작인데 행이 없다 — 이미 대기에서 빠졌다(퇴근 등)
          // 출근 기록에서만 보이던 사람(대기 문서 없음) — 대기 문서를 만들고 표시
          tx.set(
            canonical,
            {
              uid: p.uid,
              email: p.email,
              name: p.name,
              tournamentId: tid,
              joinedAt: p.joinMs || now,
              createdAt: now,
              source: "pre_shift",
              ...patchFor(true, now)
            },
            { merge: true }
          );
          return;
        }
        for (const r of existing) tx.set(r, patchFor(on, now), { merge: true });
      },
      8
    )
  );
}

/**
 * rows: 대기/근무 전 목록의 행들. on=true → 근무 전으로, false → 근무시작(대기 맨 뒤로).
 * 성공한 인원 수를 돌려준다.
 */
export async function setPreShift(rows = [], on = true) {
  if (!canManageGlobalLayoutOps()) return 0;
  const people = (rows || []).map(personOf).filter((p) => p.uid || p.name);
  if (!people.length) return 0;
  const now = Date.now();
  const before = JSON.parse(JSON.stringify(GL.globalWaiting || []));
  applyLocal(people, on, now);
  markGlobalLayoutLocalMutation(20_000);
  let ok = 0;
  const failed = [];
  for (const p of people) {
    try {
      await saveOne(p, on, now);
      ok += 1;
    } catch (err) {
      console.error("setPreShift:", p.name || p.uid, err);
      failed.push(p);
    }
  }
  if (failed.length) {
    // 실패한 사람만 되돌린다
    const tid = String(GL.tournamentId || "").trim();
    const restored = (GL.globalWaiting || []).filter((r) => !failed.some((p) => waitingRowMatchesPerson(r, tid, p)));
    for (const r of before) if (failed.some((p) => waitingRowMatchesPerson(r, tid, p))) restored.push(r);
    replaceGlobalWaitingLocal(restored);
    invalidateWaitingPanelFingerprint();
    flushOptimisticGlobalLayoutUi();
    alert(`${failed.map((p) => p.name || p.uid).join(", ")} — ${on ? "근무 전으로 옮기기" : "근무 시작"}에 실패했습니다.`);
  }
  if (ok) showToast(on ? `${ok}명 근무 전으로` : `${ok}명 근무 시작 — 대기 맨 뒤`);
  return ok;
}
