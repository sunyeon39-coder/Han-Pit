import { db } from "../firebase.js";
import {
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  where,
  setDoc,
  writeBatch,
  runTransaction,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";

import { mergeOpsProfile, normalizeUserProfile } from "../shared/auth-helpers.js";
import { canShowTournamentOpsUi } from "../shared/tournament-ops-access.js";
import {
  mergeCheckInRowIntoLocalWaiting,
  queryExistingCheckInWaitingRows,
  upsertCheckInIntoGlobalWaiting
} from "../shared/global-waiting-checkin.js";
import { globalWaitingCollectionRef } from "../shared/tournament-waiting-queue.js";
import { getTournamentId } from "./core-utils.js";
import { IX } from "./state.js";
import { writeIndexGlobalWaitingCache } from "./index-ops-session-cache.js";
import { scheduleRenderDealerOps } from "./dealer-attendance-render.js";

function indexTournamentMeta() {
  const t = IX.currentTournament;
  return t ? { id: t.id, name: t.name, logoText: t.logoText } : null;
}

function formatCheckInError(error) {
  const code = String(error?.code || "").trim();
  if (code === "permission-denied") {
    return "출근 저장 권한이 없습니다. 로그아웃 후 다시 로그인해 주세요.";
  }
  if (code === "unavailable" || code === "deadline-exceeded") {
    return "네트워크가 불안정합니다. 잠시 후 다시 출근해 주세요.";
  }
  const msg = String(error?.message || "").trim();
  return msg ? `출근 처리 중 오류: ${msg}` : "출근 처리 중 오류가 발생했습니다.";
}

/* ===============================
   SHARED WAITING & SEAT CLEAR
=============================== */
async function isUserAlreadySeated(userUid) {
  if (!userUid) return false;
  const tid = getTournamentId();
  if (!tid) return false;

  // 예전엔 모든 대회의 layout_events(투영본) 전체를 읽었다 — 이 대회 global_seats(정본)만 uid 로 조회
  try {
    const snap = await getDocs(
      query(
        collection(db, "tournaments", tid, "global_seats"),
        where("personUid", "==", String(userUid).trim())
      )
    );
    return snap.docs.some((d) => !isEmptySeatPersonName(d.data()?.person));
  } catch (err) {
    console.warn("isUserAlreadySeated:", err?.code || err);
    return false;
  }
}

function applyOptimisticIndexGlobalWaitingRow(row, tournamentId) {
  if (!row) return;
  IX.globalWaiting = mergeCheckInRowIntoLocalWaiting(IX.globalWaiting, row, tournamentId);
  // 명단을 서버에서 받기 전이면 저장하지 않는다 — 본인 한 줄만 저장돼 TV 대기에 본인만 보였다
  if (IX.globalWaitingServerSynced) writeIndexGlobalWaitingCache(tournamentId, IX.globalWaiting);
  scheduleRenderDealerOps();
}

async function appendSelfToGlobalWaiting(user, tournamentId, nickname, email, existingRowsPromise = null) {
  const uid = String(user?.uid || "").trim();
  const tid = String(tournamentId || "").trim();
  if (!uid || !tid) return false;

  try {
    const { ok, row } = await upsertCheckInIntoGlobalWaiting({
      uid,
      email,
      nickname,
      tournamentId: tid,
      existingRowsPromise
    });
    if (ok && row) applyOptimisticIndexGlobalWaitingRow(row, tid);
    return ok;
  } catch (err) {
    console.error("appendSelfToGlobalWaiting:", err);
    return false;
  }
}

/**
 * 출근 버튼을 누르자마자 미리 읽기 시작 — 프로필·"이미 앉아 있나" 확인을 출근 저장과 동시에 돌려
 * 서버 왕복을 줄인다(예전엔 저장 → 프로필 → 착석 확인을 차례로 기다려 대기 줄이 늦게 생겼다).
 * 결과는 joinSharedWaitingOnCheckIn(user, prefetch) 로 넘긴다.
 */
export function prefetchCheckInContext(user) {
  const uid = String(user?.uid || "").trim();
  if (!uid) return null;
  const userSnap = getDoc(doc(db, "users", uid));
  const seated = isUserAlreadySeated(uid);
  const existingWaiting = queryExistingCheckInWaitingRows(getTournamentId(), uid);
  // 쓰지 않고 끝나도 처리 안 된 거부 경고가 뜨지 않게
  userSnap.catch(() => {});
  existingWaiting.catch(() => {});
  return { uid, userSnap, seated, existingWaiting };
}

/**
 * @returns {Promise<boolean|{ ok: boolean, skipWaiting?: boolean }>}
 */
export async function joinSharedWaitingOnCheckIn(user, prefetch = null) {
  const tournamentId = getTournamentId();
  if (!user || !tournamentId) return false;

  try {
    const meta = indexTournamentMeta();
    const isOpsUi = canShowTournamentOpsUi(
      user?.email,
      IX.currentUserProfile,
      tournamentId,
      meta,
      user?.uid
    );

    const pre = prefetch && prefetch.uid === user.uid ? prefetch : prefetchCheckInContext(user);
    const userSnap = await pre.userSnap;
    if (!userSnap.exists()) {
      alert("유저 프로필을 찾을 수 없습니다. 허브에서 프로필을 먼저 저장해 주세요.");
      return false;
    }

    const rawData = userSnap.data() || {};
    const userProfile = mergeOpsProfile(
      IX.currentUserProfile,
      normalizeUserProfile(rawData, user.email || IX.currentUserProfile?.email || ""),
      userSnap.metadata || {},
      rawData
    );
    if (userProfile) IX.currentUserProfile = userProfile;

    const nickname = String(userProfile.nickname || "").trim();
    const email = String(userProfile.email || user.email || "").trim();
    if (!nickname) {
      alert("닉네임이 없어서 출근할 수 없습니다. 프로필에서 닉네임을 확인해주세요.");
      return false;
    }

    if (isOpsUi) {
      return { ok: true, skipWaiting: true };
    }

    const alreadySeated = await pre.seated;
    if (alreadySeated) return true;

    const appended = await appendSelfToGlobalWaiting(user, tournamentId, nickname, email, pre.existingWaiting);
    if (!appended) {
      alert("대기열 저장에 실패했습니다. 잠시 후 다시 시도해 주세요.");
      return false;
    }

    return true;
  } catch (error) {
    console.error("❌ joinSharedWaitingOnCheckIn error:", error);
    alert(formatCheckInError(error));
    return false;
  }
}

export async function removeFromSharedWaitingOnCheckOut(user, { selfOnly = false } = {}) {
  const tournamentId = getTournamentId();
  if (!user || !tournamentId) return false;

  // 근무자 본인 퇴근 — 규칙상 본인 uid 문서만 지울 수 있다. 이름·이메일로 찾은 다른 문서까지
  // 지우려 하면 배치 전체가 권한 오류로 실패한다. 남은 잔여 문서는 관리자 화면이 정리한다.
  if (selfOnly) {
    const uid = String(user.uid || "").trim();
    if (!uid) return false;
    try {
      const snap = await getDocs(
        query(globalWaitingCollectionRef(db, tournamentId), where("uid", "==", uid))
      );
      if (snap.empty) return true;
      const batch = writeBatch(db);
      snap.docs.forEach((d) => batch.delete(d.ref));
      await batch.commit();
      return true;
    } catch (error) {
      // 퇴근 자체(출석 문서)는 이미 저장됐다 — 대기 문서 정리 실패로 근무자에게 오류를 띄우지 않는다.
      console.warn("removeFromSharedWaitingOnCheckOut (self):", error?.code || error);
      return false;
    }
  }

  const uid = String(user.uid || "").trim();
  const email = String(user.email || "").trim().toLowerCase();
  const names = new Set(
    [user.displayName, user.nickname, user.name]
      .map((v) => String(v || "").trim())
      .filter(Boolean)
  );

  try {
    const collRef = globalWaitingCollectionRef(db, tournamentId);
    const refsToDelete = new Map();

    if (uid) {
      const snap = await getDocs(query(collRef, where("uid", "==", uid)));
      snap.docs.forEach((d) => refsToDelete.set(d.ref.path, d.ref));
    }
    if (names.size) {
      const snap = await getDocs(query(collRef, where("name", "in", [...names])));
      snap.docs.forEach((d) => refsToDelete.set(d.ref.path, d.ref));
    }
    if (email) {
      const snap = await getDocs(collRef);
      snap.docs.forEach((d) => {
        const itemEmail = String(d.data()?.email || "").trim().toLowerCase();
        if (itemEmail === email) refsToDelete.set(d.ref.path, d.ref);
      });
    }

    if (!refsToDelete.size) return true;

    const batch = writeBatch(db);
    for (const ref of refsToDelete.values()) batch.delete(ref);
    await batch.commit();

    return true;
  } catch (error) {
    console.error("❌ removeFromSharedWaitingOnCheckOut error:", error);
    alert(formatCheckInError(error).replace("출근", "퇴근"));
    return false;
  }
}

export async function removeUserFromAllSeatsGlobal(user) {
  if (!user?.uid) return 0;

  const tid = getTournamentId();
  if (!tid) return 0;
  const eventIds = new Set((IX.events || []).map((e) => String(e?.id || "").trim()).filter(Boolean));

  try {
    const snap = await getDocs(collection(db, "layout_events"));
    let removedCount = 0;

    await Promise.all(
      snap.docs.map(async (docSnap) => {
        const data = docSnap.data() || {};
        // layout_events 는 모든 대회가 공유하는 컬렉션 — 다른 대회 배치도의 좌석까지 비우지 않게 이 대회 것만
        const docTid = String(data.tournamentId || "").trim();
        if (docTid ? docTid !== tid : !eventIds.has(String(data.eventId || "").trim())) return;
        const seats = Array.isArray(data.seats) ? data.seats : [];
        let changed = false;

        const nextSeats = seats.map((seat) => {
          if (!seat || typeof seat !== "object") return seat;

          const personUid = String(seat.personUid || "").trim();
          if (personUid !== String(user.uid).trim()) return seat;

          changed = true;
          removedCount += 1;

          return {
            ...seat,
            person: "비어있음",
            personUid: "",
            personEmail: "",
            seatedAt: null
          };
        });

        if (!changed) return;

        await setDoc(
          docSnap.ref,
          {
            ...data,
            seats: nextSeats,
            updatedAt: Date.now()
          },
          { merge: true }
        );
      })
    );

    return removedCount;
  } catch (error) {
    if (String(error?.code || "").includes("permission-denied")) {
      return 0;
    }
    console.error("❌ removeUserFromAllSeatsGlobal error:", error);
    return 0;
  }
}

const CHECKOUT_SEAT_HISTORY_MAX = 40;

function isEmptySeatPersonName(name = "") {
  const v = String(name || "").trim();
  return !v || v === "비어있음";
}

/**
 * 관리자 퇴근 처리 — 통합배치도(tournaments/{tid}/global_seats)에서 이 사람을 뺀다.
 * removeUserFromAllSeatsGlobal 은 layout_events(개별 배치도 투영본)만 고쳐서, 통합배치도
 * 좌석엔 퇴근한 사람이 그대로 남았다.
 * - 앉아 있던 좌석: 비우고 배치 이력에 "퇴근"으로 남긴다. 그 좌석에 교대 확정 대기
 *   (incomingPerson)가 걸려 있으면 그대로 둬서 서버 10분 확정 때 그 사람이 들어간다.
 * - 교대 확정 대기로 예약돼 있던 좌석: 예약만 취소한다(기존 점유자는 그대로).
 * 관리자 권한이 필요하다(global_seats 쓰기 규칙).
 */
export async function clearUserFromGlobalSeats(tournamentId, uid) {
  const tid = String(tournamentId || "").trim();
  const safeUid = String(uid || "").trim();
  if (!tid || !safeUid) return 0;

  const seatsCol = collection(db, "tournaments", tid, "global_seats");
  const [occupiedSnap, incomingSnap] = await Promise.all([
    getDocs(query(seatsCol, where("personUid", "==", safeUid))),
    getDocs(query(seatsCol, where("incomingPersonUid", "==", safeUid)))
  ]);
  const refs = new Map();
  for (const d of [...occupiedSnap.docs, ...incomingSnap.docs]) refs.set(d.ref.path, d.ref);

  let changedCount = 0;
  for (const ref of refs.values()) {
    try {
      const changed = await runTransaction(db, async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists()) return false;
        const data = snap.data() || {};
        const now = Date.now();
        const patch = {};

        if (String(data.personUid || "").trim() === safeUid && !isEmptySeatPersonName(data.person)) {
          const history = Array.isArray(data.seatHistory) ? data.seatHistory.filter(Boolean) : [];
          history.push({
            person: String(data.person || "").trim(),
            personUid: safeUid,
            personEmail: String(data.personEmail || "").trim(),
            seatedAt: Number(data.seatedAt) || now,
            leftAt: now,
            reason: "checkout"
          });
          Object.assign(patch, {
            person: "비어있음",
            personUid: "",
            personEmail: "",
            seatedAt: null,
            status: "empty",
            seatHistory: history.slice(-CHECKOUT_SEAT_HISTORY_MAX)
          });
        }
        if (
          String(data.incomingPersonUid || "").trim() === safeUid &&
          !isEmptySeatPersonName(data.incomingPerson)
        ) {
          Object.assign(patch, {
            incomingPerson: "",
            incomingPersonUid: "",
            incomingPersonEmail: "",
            incomingAt: null
          });
        }
        if (!Object.keys(patch).length) return false;
        tx.set(ref, { ...patch, updatedAt: now, updatedAtServer: serverTimestamp() }, { merge: true });
        return true;
      });
      if (changed) changedCount += 1;
    } catch (error) {
      console.error("❌ clearUserFromGlobalSeats error:", ref.path, error);
    }
  }
  return changedCount;
}

export async function clearUserSeatNotification(uid) {
  if (!uid) return;

  try {
    await setDoc(
      doc(db, "layout_notifications", uid),
      {
        type: "seat_cleared",
        acknowledged: true,
        seatId: "",
        seatLabel: "",
        eventId: "",
        eventTitle: "",
        boxId: "",
        targetUrl: "",
        message: "",
        updatedAt: Date.now()
      },
      { merge: true }
    );
  } catch (error) {
    if (String(error?.code || "").includes("permission-denied")) {
      return;
    }
    console.error("❌ clearUserSeatNotification error:", error);
  }
}
