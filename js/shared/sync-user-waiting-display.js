import { db } from "../firebase.js";
import {
  collection,
  getDocs,
  query,
  serverTimestamp,
  where,
  writeBatch
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { globalWaitingCollectionRef } from "./tournament-waiting-queue.js";

/**
 * 닉네임 변경 후 대기 목록·출석 대기 병합에 쓰이는 표시명을 Firestore에 맞춥니다.
 * @returns {Promise<{ waitingRows: number, attendanceDocs: number }>}
 */
export async function syncUserDisplayNameAfterNicknameChange(uid = "", nickname = "") {
  const userUid = String(uid || "").trim();
  const name = String(nickname || "").trim();
  if (!userUid || !name) {
    return { waitingRows: 0, attendanceDocs: 0 };
  }

  const waitingRows = await syncGlobalWaitingNameForUser(userUid, name);
  const attendanceDocs = await syncDealerAttendanceNicknameForUser(userUid, name);
  return { waitingRows, attendanceDocs };
}

/**
 * 이 사람이 들어간 대회의 대기 행 이름을 바꾼다. 대회 목록은 출석 문서(dealer_attendance, uid)에서 찾는다.
 * 예전엔 모든 대회 global_waiting 을 한 번에 조회(collectionGroup)했는데, 보안 규칙에 그 조회를 허락하는
 * 규칙이 없어 항상 거부됐다 — 닉네임을 바꿔도 대기 명단엔 예전 이름이 남았다 (2026-12-16).
 * (uid 가 있는 대기 행은 출근(체크인)으로 생기고, 출근하면 출석 문서도 생긴다)
 */
async function syncGlobalWaitingNameForUser(userUid, name) {
  let updated = 0;
  try {
    const attSnap = await getDocs(query(collection(db, "dealer_attendance"), where("uid", "==", userUid)));
    const tids = [
      ...new Set(attSnap.docs.map((d) => String(d.data()?.tournamentId || "").trim()).filter(Boolean))
    ];
    if (!tids.length) return 0;
    const snaps = await Promise.all(
      tids.map((tid) => getDocs(query(globalWaitingCollectionRef(db, tid), where("uid", "==", userUid))))
    );
    const snap = { docs: snaps.flatMap((x) => x.docs) };
    if (!snap.docs.length) return 0;

    let batch = writeBatch(db);
    let ops = 0;

    const commitIfNeeded = async (force = false) => {
      if (!ops) return;
      if (!force && ops < 400) return;
      await batch.commit();
      batch = writeBatch(db);
      ops = 0;
    };

    for (const d of snap.docs) {
      const data = d.data() || {};
      if (String(data.name || "").trim() === name) continue;
      batch.set(
        d.ref,
        { name, updatedAt: Date.now(), updatedAtServer: serverTimestamp() },
        { merge: true }
      );
      ops += 1;
      updated += 1;
      if (ops >= 400) await commitIfNeeded(true);
    }

    await commitIfNeeded(true);
  } catch (err) {
    console.error("syncGlobalWaitingNameForUser error:", err);
  }
  return updated;
}

async function syncDealerAttendanceNicknameForUser(userUid, name) {
  let updated = 0;
  try {
    const snap = await getDocs(
      query(collection(db, "dealer_attendance"), where("uid", "==", userUid))
    );
    if (snap.empty) return 0;

    let batch = writeBatch(db);
    let ops = 0;

    const commitIfNeeded = async (force = false) => {
      if (!ops) return;
      if (!force && ops < 400) return;
      await batch.commit();
      batch = writeBatch(db);
      ops = 0;
    };

    for (const d of snap.docs) {
      const data = d.data() || {};
      if (String(data.nickname || "").trim() === name) continue;
      batch.set(d.ref, { nickname: name, updatedAt: Date.now() }, { merge: true });
      ops += 1;
      updated += 1;
      if (ops >= 400) await commitIfNeeded(true);
    }

    await commitIfNeeded(true);
  } catch (err) {
    console.error("syncDealerAttendanceNicknameForUser error:", err);
  }
  return updated;
}
