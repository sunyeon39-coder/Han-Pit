import { app, db, USING_EMULATOR } from "../firebase.js";
import { EMULATOR_HOST } from "../dev/emulator-mode.js";
import {
  collection,
  doc,
  documentId,
  getDoc,
  getDocs,
  setDoc,
  limit,
  query,
  where,
  writeBatch
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";

/** tournaments/{tid} 아래 하위 컬렉션 — 대회 문서만 지우면 이것들이 남아 같은 ID로 다시 만들 때 예전 내용이 보였다 */
const TOURNAMENT_SUBCOLLECTIONS = [
  "events",
  "global_seats",
  "global_seats_archive",
  "global_waiting",
  "global_waiting_meta",
  "dealer_pay_profiles",
  "ops_audit",
  "ops_private"
];

const BATCH_LIMIT = 450;
// 동시에 보내는 삭제 묶음 수 — 예전엔 모든 컬렉션·묶음을 하나씩 차례로 지워 데이터(출퇴근 로그·변경 기록·
// Seat 이력)가 많으면 한참 걸렸다 (2026-12-22). 대회 하나 삭제 전체에서 같이 쓰는 한도.
const MAX_PARALLEL_COMMITS = 8;

function makeLimiter(max) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= max || !queue.length) return;
    active += 1;
    const { fn, resolve, reject } = queue.shift();
    fn().then(resolve, reject).finally(() => {
      active -= 1;
      next();
    });
  };
  return (fn) =>
    new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      next();
    });
}

async function deleteRefsInBatches(refs = [], limit = makeLimiter(MAX_PARALLEL_COMMITS)) {
  const seen = new Set();
  const uniq = refs.filter((r) => {
    if (!r || seen.has(r.path)) return false;
    seen.add(r.path);
    return true;
  });
  const chunks = [];
  for (let i = 0; i < uniq.length; i += BATCH_LIMIT) chunks.push(uniq.slice(i, i + BATCH_LIMIT));
  await Promise.all(
    chunks.map((chunk) =>
      limit(() => {
        const batch = writeBatch(db);
        chunk.forEach((r) => batch.delete(r));
        return batch.commit();
      })
    )
  );
  return uniq.length;
}

/**
 * 대회에 딸린 모든 데이터를 지운다 (시스템 admin 전용 — rules 상 각 컬렉션 delete 권한 필요).
 * - tournaments/{tid}/ 하위 컬렉션 전체
 * - dealer_attendance (문서 ID `${tid}__${uid}` 또는 tournamentId 필드)
 * - dealer_attendance_logs (tournamentId 필드) — 출퇴근·인건비 기록 포함
 * - layout_events (tournamentId 필드; 컬렉션은 대회 간 공유라 해당 대회 것만)
 * 대회 문서 자체와 유저 권한 정리는 호출하는 쪽에서 한다.
 * @returns {Promise<{ deleted: number, failed: string[] }>}
 */
export async function purgeTournamentData(tournamentId = "") {
  const tid = String(tournamentId || "").trim();
  if (!tid) return { deleted: 0, failed: [] };

  const jobs = [
    ...TOURNAMENT_SUBCOLLECTIONS.map((name) => ({
      label: name,
      queries: [collection(db, "tournaments", tid, name)]
    })),
    {
      label: "dealer_attendance",
      queries: [
        query(collection(db, "dealer_attendance"), where("tournamentId", "==", tid)),
        query(
          collection(db, "dealer_attendance"),
          where(documentId(), ">=", `${tid}__`),
          where(documentId(), "<", `${tid}__`)
        )
      ]
    },
    {
      label: "dealer_attendance_logs",
      queries: [query(collection(db, "dealer_attendance_logs"), where("tournamentId", "==", tid))]
    },
    {
      label: "layout_events",
      queries: [query(collection(db, "layout_events"), where("tournamentId", "==", tid))]
    }
  ];

  // 대회 문서가 있으면 "삭제 중" 표시 — 대기 줄이 지워지며 순번이 당겨져 "곧 배치" 푸시가 가지 않게
  // (functions/queue-turn.js). 문서가 없으면(예전 데이터 정리) 트리거가 이미 건너뛴다.
  try {
    const tRef = doc(db, "tournaments", tid);
    if ((await getDoc(tRef)).exists()) await setDoc(tRef, { purging: true, purgingAt: Date.now() }, { merge: true });
  } catch (err) {
    console.warn("[purgeTournamentData] purging 표시:", err?.code || err);
  }

  // 컬렉션별로 차례로 하지 않고 한꺼번에 읽고, 삭제 묶음은 공용 한도(MAX_PARALLEL_COMMITS) 안에서 동시에 보낸다
  const limit = makeLimiter(MAX_PARALLEL_COMMITS);
  let deleted = 0;
  const failed = [];
  await Promise.all(
    jobs.map(async (job) => {
      try {
        const snaps = await Promise.all(job.queries.map((q) => getDocs(q)));
        // (deleted += await … 는 동시에 돌 때 서로 덮어써 개수가 틀린다 — 먼저 받고 더한다)
        const n = await deleteRefsInBatches(snaps.flatMap((s) => s.docs.map((d) => d.ref)), limit);
        deleted += n;
      } catch (err) {
        console.error(`[purgeTournamentData] ${job.label}:`, err);
        failed.push(job.label);
      }
    })
  );
  return { deleted, failed };
}

const EMULATOR_FUNCTIONS_PORT = 5001;

/**
 * 대회 삭제를 서버(functions/tournament-purge.js purgeTournament)에 맡긴다 — 대회 문서와 모든 데이터를
 * 서버가 한 번에 지워 브라우저보다 훨씬 빠르고, 탭을 닫아도 멈추지 않는다.
 * 서버 호출이 안 되면(배포 전·네트워크 등) { ok: false } — 호출하는 쪽이 브라우저 삭제로 대신한다.
 * 권한 없음(permission-denied)은 브라우저로 해도 안 되므로 그대로 실패로 돌려준다.
 * @returns {Promise<{ ok: boolean, deleted?: number, denied?: boolean }>}
 */
export async function purgeTournamentOnServer(tournamentId = "") {
  const tid = String(tournamentId || "").trim();
  if (!tid) return { ok: false };
  try {
    const { getFunctions, httpsCallable, connectFunctionsEmulator } = await import(
      "https://www.gstatic.com/firebasejs/11.10.0/firebase-functions.js"
    );
    const functions = getFunctions(app, "asia-northeast3");
    if (USING_EMULATOR && !functions.__hanpitEmu) {
      connectFunctionsEmulator(functions, EMULATOR_HOST, EMULATOR_FUNCTIONS_PORT);
      functions.__hanpitEmu = true;
    }
    const call = httpsCallable(functions, "purgeTournament", { timeout: 540000 });
    const res = await call({ tournamentId: tid });
    return { ok: true, deleted: Number(res?.data?.deleted) || 0 };
  } catch (err) {
    const code = String(err?.code || "");
    console.warn("[purgeTournamentOnServer]", code || err);
    if (code.endsWith("permission-denied")) return { ok: false, denied: true };
    return { ok: false };
  }
}

/** 예전에 같은 ID로 쓰다 대회 문서만 지워진 경우 — 남아 있는 데이터가 있는지 가볍게 확인 */
export async function hasLeftoverTournamentData(tournamentId = "") {
  const tid = String(tournamentId || "").trim();
  if (!tid) return false;
  const probes = [
    ...["events", "global_seats", "global_waiting"].map((name) =>
      query(collection(db, "tournaments", tid, name), limit(1))
    ),
    query(collection(db, "dealer_attendance"), where("tournamentId", "==", tid), limit(1)),
    query(collection(db, "dealer_attendance_logs"), where("tournamentId", "==", tid), limit(1))
  ];
  const snaps = await Promise.all(probes.map((q) => getDocs(q).catch(() => null)));
  return snaps.some((s) => s && !s.empty);
}
