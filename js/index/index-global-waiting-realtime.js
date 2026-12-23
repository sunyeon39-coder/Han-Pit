import { db } from "../firebase.js";
import { onSnapshot } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { globalWaitingCollectionRef } from "../shared/tournament-waiting-queue.js";
import { getTournamentId } from "./core-utils.js";
import { IX } from "./state.js";
import { scheduleRenderDealerOps } from "./dealer-attendance-render.js";
import { writeIndexGlobalWaitingCache } from "./index-ops-session-cache.js";
import { bootstrapIndexDealerOps } from "./index-ops-bootstrap.js";

function shouldKeepCachedGlobalWaiting(snap, nextWaiting = []) {
  if (snap?.metadata?.hasPendingWrites) return false;
  if (!snap?.metadata?.fromCache) return false;
  if (!IX.globalWaiting.length) return false;
  if (snap.empty) return true;
  return nextWaiting.length === 0;
}

function shouldRefreshWaitingFromServer(snap, nextWaiting = []) {
  if (!snap?.metadata?.fromCache) return false;
  return snap.empty || nextWaiting.length === 0;
}

export function bindIndexGlobalWaitingRealtime() {
  if (IX.stopGlobalWaitingWatch) {
    IX.stopGlobalWaitingWatch();
    IX.stopGlobalWaitingWatch = null;
  }

  const tournamentId = getTournamentId();
  if (!tournamentId) {
    return;
  }
  IX.globalWaitingServerSynced = false;

  IX.stopGlobalWaitingWatch = onSnapshot(
    globalWaitingCollectionRef(db, tournamentId),
    (snap) => {
      const nextWaiting = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
      if (shouldKeepCachedGlobalWaiting(snap, nextWaiting)) {
        if (shouldRefreshWaitingFromServer(snap, nextWaiting)) {
          void bootstrapIndexDealerOps();
        }
        return;
      }
      IX.globalWaiting = nextWaiting;
      if (!snap.metadata?.fromCache) {
        IX.globalWaitingServerSynced = true;
        // 서버로 확인된 목록만 저장 — TV 가 처음 그리는 값. 기기 캐시 결과엔 본인 행만 있을 수 있다 (2026-12-23)
        writeIndexGlobalWaitingCache(tournamentId, nextWaiting);
      }
      scheduleRenderDealerOps();

      if (shouldRefreshWaitingFromServer(snap, nextWaiting)) {
        void bootstrapIndexDealerOps();
      }
    },
    (err) => {
      console.error("bindIndexGlobalWaitingRealtime error:", err);
      void bootstrapIndexDealerOps();
    }
  );
}
