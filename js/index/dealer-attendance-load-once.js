import { auth } from "../firebase.js";
import {
  getDoc,
  getDocFromServer,
  getDocs,
  getDocsFromServer
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import {
  dealerAttendanceQueryForTournament,
  filterAttendanceDocsForTournament
} from "../shared/dealer-attendance-query.js";

import { getTournamentId } from "./core-utils.js";
import { IX } from "./state.js";
import { getAttendanceRef, parseTournamentIdFromAttendanceDocId } from "./dealer-attendance-refs.js";
import { normalizeAttendanceDoc } from "./dealer-attendance-derived.js";
import { scheduleRenderDealerOps } from "./dealer-attendance-render.js";
import { maybeResetMyStaleOperationalDayAttendance } from "./dealer-attendance-operational-day-reset.js";
import { loadTournamentDealerRosterOnce } from "./dealer-attendance-roster.js";
import { indexCanUseTournamentOps } from "./index-ops-tournament-meta.js";
import {
  isFirestoreQuotaCoolingDown,
  noteFirestoreQuotaExceeded
} from "../shared/firestore-quota-guard.js";

let loadDealerAttendanceInflight = null;
let loadDealerAttendanceRerun = null;

function applyAttendanceDocs(docs = [], tournamentId = "") {
  const tid = String(tournamentId || "").trim();
  IX.dealerAttendanceMap.clear();
  filterAttendanceDocsForTournament(docs, tid).forEach((d) => {
    const data = d.data() || {};
    const docTid =
      parseTournamentIdFromAttendanceDocId(d.id) || String(data.tournamentId || "").trim();
    IX.dealerAttendanceMap.set(
      d.id,
      normalizeAttendanceDoc({
        ...data,
        tournamentId: docTid,
        uid: String(data.uid || d.id.split("__").pop() || "").trim()
      })
    );
  });
}

export async function loadDealerAttendanceOnce(options = {}) {
  const forceServer = options.forceServer === true;
  // 이미 읽는 중이면 그 결과는 이번 요청(예: 퇴근 저장 직후) 전에 시작된 것 — 끝나면 한 번 더 읽는다.
  // 예전엔 진행 중인 예전 읽기를 그대로 돌려줘, 방금 바꾼 상태를 끝내 다시 읽지 않았다.
  if (loadDealerAttendanceInflight) {
    if (!loadDealerAttendanceRerun) {
      loadDealerAttendanceRerun = loadDealerAttendanceInflight.then(() => {
        loadDealerAttendanceRerun = null;
        return loadDealerAttendanceOnce(options);
      });
    }
    return loadDealerAttendanceRerun;
  }

  loadDealerAttendanceInflight = (async () => {
    const tournamentId = getTournamentId();
    const user = auth.currentUser;
    if (!tournamentId || !user) return;
    // 읽는 사이 실시간 스냅샷이 왔으면 그게 더 최신 — 늦게 도착한 이 결과로 덮지 않는다.
    // (느린 와이파이에서 퇴근 처리 전에 시작된 읽기가 나중에 도착해, 퇴근한 사람이 블락·대기로 되돌아 보였다)
    const realtimeRevAtStart = IX.dealerAttendanceRealtimeRev;
    const realtimeMovedOn = () => IX.dealerAttendanceRealtimeRev !== realtimeRevAtStart;

    try {
      if (indexCanUseTournamentOps(user)) {
        const adminTournamentId = getTournamentId();
        if (!adminTournamentId) {
          scheduleRenderDealerOps();
          return;
        }

        const q = dealerAttendanceQueryForTournament(adminTournamentId);
        let snap = await getDocs(q);
        const shouldFetchServer = forceServer || snap.empty;

        if (shouldFetchServer && !isFirestoreQuotaCoolingDown()) {
          try {
            const serverSnap = await getDocsFromServer(q);
            if (forceServer || serverSnap.size > 0 || snap.empty) {
              snap = serverSnap;
            }
          } catch (err) {
            noteFirestoreQuotaExceeded(err);
            console.warn("loadDealerAttendanceOnce server:", err?.code || err);
          }
        }

        if (!realtimeMovedOn()) applyAttendanceDocs(snap.docs, adminTournamentId);
        void loadTournamentDealerRosterOnce();
      } else {
        const ref = getAttendanceRef(tournamentId, user.uid);
        let snap = await getDoc(ref);

        if ((forceServer || !snap.exists()) && !isFirestoreQuotaCoolingDown()) {
          try {
            const serverSnap = await getDocFromServer(ref);
            if (forceServer || serverSnap.exists()) snap = serverSnap;
          } catch (err) {
            noteFirestoreQuotaExceeded(err);
            console.warn("loadDealerAttendanceOnce user server:", err?.code || err);
          }
        }

        if (!realtimeMovedOn()) {
          IX.dealerAttendanceMap.clear();
          if (snap.exists()) {
            IX.dealerAttendanceMap.set(snap.id, normalizeAttendanceDoc(snap.data() || {}));
          }
        }
      }

      await maybeResetMyStaleOperationalDayAttendance(user);
      scheduleRenderDealerOps();
    } catch (err) {
      console.error("loadDealerAttendanceOnce error:", err);
    }
  })().finally(() => {
    loadDealerAttendanceInflight = null;
  });

  return loadDealerAttendanceInflight;
}
