import {
  collection,
  getDocs,
  getDocsFromServer,
  query,
  setDoc,
  where
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";

import { db } from "../firebase.js";
import { getTournamentId } from "./core-utils.js";
import { IX } from "./state.js";
import { getAttendanceDocId, getAttendanceRef } from "./dealer-attendance-refs.js";
import { normalizeAttendanceDoc } from "./dealer-attendance-derived.js";
import {
  applyOperationalDayToAttendance,
  isStaleOperationalDayAttendance
} from "../shared/attendance-operational-day.js";
import {
  findGlobalWaitingRowForUid,
  getWaitingRowJoinMs,
  globalWaitingCollectionRef,
  hasFreshGlobalWaitingForUid
} from "../shared/tournament-waiting-queue.js";
import { removeFromSharedWaitingOnCheckOut } from "./dealer-attendance-waiting.js";
import { writeAttendanceLog } from "./dealer-attendance-logs.js";
import { getNowMs } from "./dealer-attendance-format.js";

const resetInflight = new Set();

async function loadGlobalWaitingRows(tournamentId = "") {
  const tid = String(tournamentId || "").trim();
  if (!tid) return IX.globalWaiting || [];
  try {
    const snap = await getDocs(globalWaitingCollectionRef(db, tid));
    return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  } catch (err) {
    console.warn("loadGlobalWaitingRows:", err?.code || err);
    return IX.globalWaiting || [];
  }
}

/**
 * 지금 Seat 에 앉아 있거나 교대 예정으로 잡혀 있나 — 서버에서 직접 본다(화면의 좌석 정보는 아직 안 왔을 수 있다).
 * 읽지 못하면 true(안전하게 "앉아 있음"으로 보고 초기화하지 않는다).
 */
async function isUidSeatedOnServer(tournamentId = "", uid = "") {
  const tid = String(tournamentId || "").trim();
  const safeUid = String(uid || "").trim();
  if (!tid || !safeUid) return false;
  const seats = collection(db, "tournaments", tid, "global_seats");
  try {
    const [sat, incoming] = await Promise.all([
      getDocsFromServer(query(seats, where("personUid", "==", safeUid))),
      getDocsFromServer(query(seats, where("incomingPersonUid", "==", safeUid)))
    ]);
    const occupied = sat.docs.some((d) => {
      const person = String(d.data()?.person || "").trim();
      return person && person !== "비어있음";
    });
    return occupied || !incoming.empty;
  } catch (err) {
    console.warn("isUidSeatedOnServer:", err?.code || err);
    return true;
  }
}

function buildWaitingHealPayload(current = {}, waitRow = {}, tournamentId = "") {
  const now = getNowMs();
  const joinMs = getWaitingRowJoinMs(waitRow) || now;
  return {
    uid: String(current.uid || waitRow.uid || "").trim(),
    nickname: String(current.nickname || waitRow.name || "").trim(),
    email: String(current.email || waitRow.email || "").trim(),
    tournamentId: String(tournamentId || "").trim(),
    status: "waiting",
    checkedInAt: joinMs,
    checkedOutAt: null,
    breakStartedAt: null,
    totalBreakMs: 0,
    statusChangedAt: joinMs,
    currentEventId: "",
    currentBoxId: "",
    currentSeatId: "",
    currentSeatLabel: "",
    updatedAt: now
  };
}

function buildOperationalDayResetPayload(row = {}) {
  const now = getNowMs();
  return {
    uid: String(row.uid || "").trim(),
    nickname: String(row.nickname || "").trim(),
    email: String(row.email || "").trim(),
    tournamentId: String(row.tournamentId || getTournamentId() || "").trim(),
    status: "off",
    checkedInAt: null,
    checkedOutAt: null,
    breakStartedAt: null,
    totalBreakMs: 0,
    currentEventId: "",
    currentBoxId: "",
    currentSeatId: "",
    currentSeatLabel: "",
    updatedAt: now
  };
}

export function normalizeAttendanceForOperationalDay(data = {}) {
  const row = normalizeAttendanceDoc(data);
  return applyOperationalDayToAttendance(row);
}

export async function persistOperationalDayResetForUid(uid = "", prevRow = null) {
  const safeUid = String(uid || "").trim();
  const tournamentId = getTournamentId();
  if (!safeUid || !tournamentId) return false;
  if (resetInflight.has(safeUid)) return false;

  const docId = getAttendanceDocId(tournamentId, safeUid);
  const current = prevRow || IX.dealerAttendanceMap.get(docId);
  if (!current) return false;
  if (String(current.status || "").trim() === "checked_out") return false;
  if (!isStaleOperationalDayAttendance(current)) return false;

  // 06:00 전에 출근해 지금도 Seat 에서 근무 중(밤샘)이면 초기화하지 않는다 — 예전엔 앉아 있는 사람의
  // 출석을 "출근 전(off)"으로 덮어써, TV 에선 근무 중인데 index 는 "출근 전"이었다 (2026-12-23)
  if (await isUidSeatedOnServer(tournamentId, safeUid)) return false;

  const globalWaiting = await loadGlobalWaitingRows(tournamentId);
  if (hasFreshGlobalWaitingForUid(globalWaiting, tournamentId, safeUid)) {
    const waitRow = findGlobalWaitingRowForUid(globalWaiting, tournamentId, safeUid);
    resetInflight.add(safeUid);
    try {
      const payload = buildWaitingHealPayload(current, waitRow || {}, tournamentId);
      await setDoc(getAttendanceRef(tournamentId, safeUid), payload, { merge: true });
      IX.dealerAttendanceMap.set(docId, payload);
      return true;
    } catch (err) {
      console.warn("persistOperationalDayResetForUid heal:", err?.code || err);
      return false;
    } finally {
      resetInflight.delete(safeUid);
    }
  }

  resetInflight.add(safeUid);
  try {
    const stillQueued = findGlobalWaitingRowForUid(globalWaiting, tournamentId, safeUid);
    if (stillQueued) {
      const payload = buildWaitingHealPayload(current, stillQueued, tournamentId);
      await setDoc(getAttendanceRef(tournamentId, safeUid), payload, { merge: true });
      IX.dealerAttendanceMap.set(docId, payload);
      return true;
    }

    const payload = buildOperationalDayResetPayload(current);
    await setDoc(getAttendanceRef(tournamentId, safeUid), payload, { merge: true });
    IX.dealerAttendanceMap.set(docId, payload);
    await removeFromSharedWaitingOnCheckOut({ uid: safeUid });
    void writeAttendanceLog({
      uid: safeUid,
      nickname: payload.nickname,
      action: "operational_day_reset",
      tournamentId,
      eventId: "",
      boxId: "",
      seatId: "",
      seatLabel: ""
    }).catch((err) => console.warn("operational_day_reset log:", err));
    return true;
  } catch (err) {
    console.warn("persistOperationalDayResetForUid:", err?.code || err);
    return false;
  } finally {
    resetInflight.delete(safeUid);
  }
}

export async function maybeResetMyStaleOperationalDayAttendance(user) {
  if (!user?.uid) return false;
  const tournamentId = getTournamentId();
  if (!tournamentId) return false;
  const docId = getAttendanceDocId(tournamentId, user.uid);
  const current = IX.dealerAttendanceMap.get(docId);
  if (!isStaleOperationalDayAttendance(current)) return false;
  return persistOperationalDayResetForUid(user.uid, current);
}
