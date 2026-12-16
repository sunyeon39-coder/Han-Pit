/** 좌석에서 사라진 사람을 대기로 되돌리기, 대기 배열 차이 저장 — realtime.js 에서 분리 */
import { db } from "../firebase.js";
import {
  deleteDoc,
  getDocs,
  serverTimestamp,
  setDoc
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { runSerializedGlobalWaitingWrite } from "./global-waiting-write-lock.js";
import { GL } from "./state.js";
import { getAttendanceRef, isEmptyPerson } from "./utils.js";
import { rebuildWaitingAfterSeatToWait, waitingRowMatchesPerson } from "./fs-waiting-merge.js";
import { globalWaitingCollectionRef, globalWaitingDocRef } from "../shared/tournament-waiting-queue.js";
import { diffGlobalWaitingRows } from "./waiting-entry-refs.js";

/**
 * 힐링/복구성 백그라운드 작업은 완벽한 원자성보다 "바뀐 것만 건드리기"가 더 중요해서
 * 트랜잭션 대신 병렬 setDoc/deleteDoc으로 처리한다(다음 힐링 패스에서 자연히 수렴한다).
 */
export async function applyGlobalWaitingArrayDiff(tournamentId, prevArr = [], nextArr = []) {
  const { toSet, toDelete } = diffGlobalWaitingRows(prevArr, nextArr);
  const writes = [
    ...toSet.map(({ id, data }) => setDoc(globalWaitingDocRef(db, tournamentId, id), data)),
    ...toDelete.map((id) => deleteDoc(globalWaitingDocRef(db, tournamentId, id)))
  ];
  if (writes.length) await Promise.all(writes);
}

function personIdentityKey(person = {}) {
  const uid = String(person.uid || "").trim();
  const email = String(person.email || "").trim().toLowerCase();
  const name = String(person.name || "").trim();
  if (uid) return `uid:${uid}`;
  if (email) return `email:${email}`;
  if (name) return `name:${name}`;
  return "";
}

function isPersonStillSeated(seats = [], person = {}) {
  const uid = String(person.uid || "").trim();
  const email = String(person.email || "").trim().toLowerCase();
  const name = String(person.name || "").trim();
  return seats.some((s) => {
    if (isEmptyPerson(String(s?.person || "").trim())) return false;
    const sUid = String(s?.personUid || "").trim();
    const sEmail = String(s?.personEmail || "").trim().toLowerCase();
    const sName = String(s?.person || "").trim();
    if (uid && sUid && uid === sUid) return true;
    if (email && sEmail && email === sEmail) return true;
    if (!uid && !email && name && sName === name) return true;
    return false;
  });
}

export async function recoverRemovedSeatPeopleToWaiting(removedSeats = [], currentSeats = []) {
  if (!GL.tournamentId || !Array.isArray(removedSeats) || !removedSeats.length) return;
  const people = [];
  const seen = new Set();
  for (const seat of removedSeats) {
    const person = {
      uid: String(seat?.personUid || "").trim(),
      email: String(seat?.personEmail || "").trim(),
      name: String(seat?.person || "").trim()
    };
    if (isEmptyPerson(person.name)) continue;
    const key = personIdentityKey(person);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (isPersonStillSeated(currentSeats, person)) continue;
    // 600ms 기다리는 사이 다른 Seat 에 앉았거나 저장이 끝났을 수 있다 — 지금 화면 기준으로 한 번 더
    if (isPersonStillSeated(GL.globalSeats, person)) continue;
    // 이미 퇴근한 사람은 대기로 되살리지 않는다(2026-12-12)
    if (person.uid && String(GL.attendanceByUid?.get?.(person.uid)?.status || "").trim() === "checked_out") continue;
    people.push(person);
  }
  if (!people.length) return;

  const now = Date.now();
  await runSerializedGlobalWaitingWrite(async () => {
    const snap = await getDocs(globalWaitingCollectionRef(db, GL.tournamentId));
    const startArr = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    let nextWaiting = startArr;
    const attendanceWrites = [];
    for (const p of people) {
      if (startArr.some((w) => waitingRowMatchesPerson(w, GL.tournamentId, p))) continue;
      nextWaiting = rebuildWaitingAfterSeatToWait(nextWaiting, GL.tournamentId, p, now, {
        source: "seat_removed_recovery",
        resetJoinedAt: true
      });
      if (!p.uid) continue;
      attendanceWrites.push(
        setDoc(
          getAttendanceRef(db, GL.tournamentId, p.uid),
          {
            uid: p.uid,
            email: p.email,
            name: p.name,
            tournamentId: GL.tournamentId,
            status: "waiting",
            statusChangedAt: now,
            updatedAt: now,
            updatedAtServer: serverTimestamp()
          },
          { merge: true }
        )
      );
    }
    await Promise.all([
      ...attendanceWrites,
      applyGlobalWaitingArrayDiff(GL.tournamentId, startArr, nextWaiting)
    ]);
  });
}
