/** 출퇴근 로그 정리 — 매일 새벽 45일 초과 · 대회당 30000건 · 전체 80000건 초과 삭제 + 변경 기록 정리 (index.js 에서 분리) */
const {onSchedule} = require("firebase-functions/v2/scheduler");
const {pruneOpsAudit} = require("./ops-audit");

function buildAttendanceLogPrune({db}) {
  const ATTENDANCE_LOGS = "dealer_attendance_logs";
  const LOG_RETENTION_DAYS = 45;
  const LOG_MAX_TOTAL = 80000;
  const LOG_MAX_PER_TOURNAMENT = 30000;
  const LOG_DELETE_BATCH = 400;

  async function deleteLogQuery(queryRef, batchSize = LOG_DELETE_BATCH) {
    const snap = await queryRef.limit(batchSize).get();
    if (snap.empty) return 0;
    const batch = db.batch();
    snap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
    return snap.size;
  }

  async function pruneLogsOlderThan(cutoffMs) {
    let deleted = 0;
    for (let round = 0; round < 30; round++) {
      const n = await deleteLogQuery(
        db.collection(ATTENDANCE_LOGS).where("createdAt", "<", cutoffMs)
      );
      if (!n) break;
      deleted += n;
    }
    return deleted;
  }

  /** query 결과 중 createdAt 오래된 순으로 excess 건을 삭제 — 예전처럼 상한+1건을 통째로 읽지 않는다 */
  async function deleteOldestExcess(baseQuery, excess, maxRounds = 30) {
    let deleted = 0;
    for (let round = 0; round < maxRounds && deleted < excess; round++) {
      const n = await deleteLogQuery(
        baseQuery.orderBy("createdAt", "asc"),
        Math.min(LOG_DELETE_BATCH, excess - deleted)
      );
      if (!n) break;
      deleted += n;
    }
    return deleted;
  }

  async function pruneGlobalExcess() {
    // 예전엔 최신 80001건을 매일 읽어 개수를 셌다 — count() 집계 쿼리로 대체
    const total = (await db.collection(ATTENDANCE_LOGS).count().get()).data().count;
    const excess = total - LOG_MAX_TOTAL;
    if (excess <= 0) return 0;
    return deleteOldestExcess(db.collection(ATTENDANCE_LOGS), excess);
  }

  async function prunePerTournamentExcess() {
    const seed = await db
      .collection(ATTENDANCE_LOGS)
      .orderBy("createdAt", "desc")
      .limit(400)
      .get();
    const tids = new Set();
    seed.docs.forEach((d) => {
      const tid = String(d.data()?.tournamentId || "").trim();
      if (tid) tids.add(tid);
    });

    let deleted = 0;
    for (const tid of tids) {
      const base = db.collection(ATTENDANCE_LOGS).where("tournamentId", "==", tid);
      const count = (await base.count().get()).data().count;
      const excess = count - LOG_MAX_PER_TOURNAMENT;
      if (excess <= 0) continue;
      deleted += await deleteOldestExcess(base, excess, 15);
    }
    return deleted;
  }

  /** 매일 새벽 — 45일 초과·대회당 30000건·전체 80000건 초과 로그 정리 */
  const pruneDealerAttendanceLogs = onSchedule(
    {
      schedule: "0 4 * * *",
      timeZone: "Asia/Seoul",
      region: "asia-northeast3"
    },
    async () => {
      const cutoff = Date.now() - LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
      const byAge = await pruneLogsOlderThan(cutoff);
      const byTournament = await prunePerTournamentExcess();
      const byTotal = await pruneGlobalExcess();
      let opsAudit = 0;
      try {
        opsAudit = await pruneOpsAudit(db);
      } catch (e) {
        console.error("[pruneDealerAttendanceLogs] ops_audit prune failed", e?.message || e);
      }
      console.info("[pruneDealerAttendanceLogs]", {byAge, byTournament, byTotal, opsAudit});
    }
  );

  return {pruneDealerAttendanceLogs};
}

module.exports = {buildAttendanceLogPrune};
