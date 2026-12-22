/**
 * 대회 삭제 (서버) — 허브「대회 삭제」가 부른다. 예전엔 브라우저가 컬렉션마다 전부 내려받아 450건씩
 * 차례로 지워, 출퇴근 로그·변경 기록·Seat 이력이 많으면 한참 걸렸고 탭을 닫으면 중간에 멈췄다.
 * 서버(같은 리전, Admin SDK BulkWriter)가 한 번에 지운다.
 *
 * 지우는 것 (클라이언트 js/hub/tournament-purge.js 와 같은 범위):
 *   - tournaments/{tid} 문서와 그 아래 하위 컬렉션 전부 (recursiveDelete)
 *   - dealer_attendance (tournamentId 필드 또는 문서 ID `${tid}__…`)
 *   - dealer_attendance_logs, layout_events (tournamentId 필드)
 * 시작할 때 tournaments/{tid}.purging = true 를 남긴다 — 대기 줄이 지워지며 순번이 당겨져 "곧 배치" 푸시가
 * 가지 않게 queue-turn 트리거가 본다. 끝나고 몇 초 뒤 한 번 더 훑어 트리거가 뒤늦게 만든 문서도 지운다.
 * 유저 권한 정리(allowedEvents 등)는 기존처럼 화면이 한다.
 * 시스템 관리자만 (firestore.rules isAdminEmailToken 과 같은 기준).
 */
const {onCall, HttpsError} = require("firebase-functions/v2/https");
const {getFirestore, FieldPath} = require("firebase-admin/firestore");

const norm = (v) => String(v || "").trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SWEEP_DELAY_MS = 2000;
// BulkWriter 는 기본으로 초당 500건부터 천천히 올린다(남의 트래픽 보호용) — 우리 대회 데이터를 지우는 거라
// 처음부터 빠르게. (초당 500건이면 로그가 수만 건일 때 수십 초가 걸린다)
const WRITER_OPTS = {throttling: {initialOpsPerSecond: 5000, maxOpsPerSecond: 20000}};

function isValidTid(tid) {
  return !!tid && tid.length <= 200 && !tid.includes("/") && tid !== "." && tid !== ".." && !/^__.*__$/.test(tid);
}

async function deleteQueryDocs(db, writer, query) {
  const snap = await query.get();
  for (const d of snap.docs) void writer.delete(d.ref);
  return snap.size;
}

/** 대회 데이터 지우기 — 지운 문서 수(대략) */
async function purgeTournamentServer(db, tid) {
  const tRef = db.doc(`tournaments/${tid}`);
  // 트리거가 볼 표시 — 문서가 없으면 만들어지지만 곧 같이 지워진다
  await tRef.set({purging: true, purgingAt: Date.now()}, {merge: true});

  let deleted = 0;
  const writer = db.bulkWriter(WRITER_OPTS);
  writer.onWriteResult(() => {
    deleted += 1;
  });
  const att = db.collection("dealer_attendance");
  await Promise.all([
    deleteQueryDocs(db, writer, att.where("tournamentId", "==", tid)),
    deleteQueryDocs(db, writer, att.where(FieldPath.documentId(), ">=", `${tid}__`).where(FieldPath.documentId(), "<", `${tid}__`)),
    deleteQueryDocs(db, writer, db.collection("dealer_attendance_logs").where("tournamentId", "==", tid)),
    deleteQueryDocs(db, writer, db.collection("layout_events").where("tournamentId", "==", tid))
  ]);
  await writer.close();

  const recursiveWriter = db.bulkWriter(WRITER_OPTS);
  recursiveWriter.onWriteResult(() => {
    deleted += 1;
  });
  await db.recursiveDelete(tRef, recursiveWriter);

  // 트리거(변경 기록·순번 알림 등)가 지우는 도중 쓴 문서가 하위 컬렉션을 다시 만들 수 있다 — 한 번 더
  await sleep(SWEEP_DELAY_MS);
  await db.recursiveDelete(tRef, db.bulkWriter(WRITER_OPTS));
  return deleted;
}

function buildTournamentPurge({region, systemAdminEmails = []}) {
  const admins = new Set(systemAdminEmails.map((e) => norm(e).toLowerCase()));
  const purgeTournament = onCall({region, timeoutSeconds: 540, memory: "512MiB"}, async (request) => {
    const email = norm(request.auth && request.auth.token && request.auth.token.email).toLowerCase();
    if (!email || !admins.has(email)) throw new HttpsError("permission-denied", "시스템 관리자만 대회를 삭제할 수 있습니다.");
    const tid = norm(request.data && request.data.tournamentId);
    if (!isValidTid(tid)) throw new HttpsError("invalid-argument", "잘못된 대회 ID");
    const t0 = Date.now();
    const deleted = await purgeTournamentServer(getFirestore(), tid);
    console.info("[purgeTournament]", tid, "deleted", deleted, "in", Date.now() - t0, "ms by", email);
    return {deleted};
  });
  return {purgeTournament};
}

module.exports = {buildTournamentPurge, purgeTournamentServer, isValidTid};
