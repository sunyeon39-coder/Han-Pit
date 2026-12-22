/**
 * 변경 기록 (누가 · 언제 · 무엇을) — 통합 배치도에서 "이거 누가 바꿨어요?"에 답하기 위한 기록.
 *
 * 클라이언트 쓰기 지점이 수십 곳이라 화면 코드에 기록을 넣지 않고, 쓰기 직후 서버 트리거
 * (auth context 포함)가 바뀐 내용을 보고 tournaments/{tid}/ops_audit 에 남긴다.
 *  - 구버전 화면에서 한 변경도 빠지지 않고, 클라이언트가 기록을 조작할 수 없다(rules: 쓰기 금지).
 *  - 기록 실패가 실제 작업(좌석 배치 등)을 막지 않는다.
 * 대상: Seat 배치·비우기·교체·교대 예약/취소/확정·비상/Break·Seat 추가/삭제,
 *       대기 BLOCK·근무 전/근무 시작·수동 +대기, 강제 퇴근·출근 시각 수정.
 * 근무자 본인의 출근·퇴근 같은 일상 동작은 남기지 않는다(기록이 묻히지 않게). 서버 자동 동작은
 * 교대 확정만 "서버"로 남긴다.
 */
const {onDocumentWrittenWithAuthContext} = require("firebase-functions/v2/firestore");
const {getFirestore} = require("firebase-admin/firestore");

const RETENTION_DAYS = 30;
const SERVER = {uid: "", name: "서버", server: true};

const norm = (v) => String(v ?? "").trim();
const isEmptyName = (n) => !norm(n) || norm(n) === "비어있음";

function toMs(v) {
  if (v == null) return 0;
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? v : 0;
  if (typeof v.toMillis === "function") return v.toMillis();
  return 0;
}

function hhmm(ms) {
  if (!ms) return "-";
  return new Date(ms).toLocaleTimeString("ko-KR", {timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", hour12: false});
}

function occupant(d = {}) {
  const name = norm(d.person);
  return isEmptyName(name) ? null : {name, uid: norm(d.personUid)};
}

function incoming(d = {}) {
  const name = norm(d.incomingPerson);
  return isEmptyName(name) ? null : {name, uid: norm(d.incomingPersonUid)};
}

function samePerson(a, b) {
  if (!a || !b) return !a && !b;
  if (a.uid && b.uid) return a.uid === b.uid;
  return a.name === b.name;
}

function alertKind(d = {}) {
  const k = norm(d.alertKind);
  if (k === "emergency" || k === "break") return k;
  return d.alertActive === true ? "emergency" : "";
}

function seatLabelOf(d = {}, fallbackId = "") {
  const raw = norm(d.label) || norm(d.no) || norm(d.seatId) || fallbackId;
  return /^\d+$/.test(raw) ? `SEAT ${raw}` : raw;
}

/* ---------------- 순수 분류 함수 (테스트 대상) ---------------- */

/** global_seats 변경 → [{kind, text, names}] */
function classifySeatChange(before, after, seatDocId = "") {
  const out = [];
  const label = seatLabelOf(after || before || {}, seatDocId);
  if (!before && after) {
    const p = occupant(after);
    out.push({kind: "seat_add", text: `${label} 추가${p ? ` (${p.name})` : ""}`, names: p ? [p.name] : []});
    return out;
  }
  if (before && !after) {
    const p = occupant(before);
    out.push({kind: "seat_delete", text: `${label} 삭제${p ? ` (${p.name} 앉아 있던 자리)` : ""}`, names: p ? [p.name] : []});
    return out;
  }
  if (!before || !after) return out;

  const pb = occupant(before);
  const pa = occupant(after);
  const ib = incoming(before);
  const ia = incoming(after);

  if (!samePerson(pb, pa)) {
    if (ib && !ia && samePerson(pa, ib)) {
      out.push({kind: "swap_finalize", text: `${label} 교대 확정: ${pb ? pb.name : "빈 자리"} → ${pa.name}`, names: [pa.name, pb?.name].filter(Boolean)});
    } else if (!pb && pa) {
      out.push({kind: "assign", text: `${label} 배치: ${pa.name}`, names: [pa.name]});
    } else if (pb && !pa) {
      out.push({kind: "clear", text: `${label} 비우기: ${pb.name}`, names: [pb.name]});
    } else {
      out.push({kind: "replace", text: `${label} 교체: ${pb.name} → ${pa.name}`, names: [pb.name, pa.name]});
    }
  } else if (!samePerson(ib, ia)) {
    if (!ib && ia) {
      out.push({kind: "swap_reserve", text: `${label} 교대 예약: ${pa ? pa.name : "빈 자리"} → ${ia.name}${after.instantConfirm === true ? " (즉시)" : ""}`, names: [ia.name, pa?.name].filter(Boolean)});
    } else if (ib && !ia) {
      out.push({kind: "swap_cancel", text: `${label} 교대 취소: ${ib.name}`, names: [ib.name]});
    } else {
      out.push({kind: "swap_change", text: `${label} 교대 예약 변경: ${ib.name} → ${ia.name}`, names: [ib.name, ia.name]});
    }
  }

  const kb = alertKind(before);
  const ka = alertKind(after);
  if (kb !== ka) {
    const nm = {emergency: "비상", break: "Break"};
    out.push({kind: "alert", text: ka ? `${label} ${nm[ka]} 표시` : `${label} ${nm[kb]} 표시 해제`, names: pa ? [pa.name] : []});
  }
  return out;
}

/** global_waiting 변경 → [{kind, text, names}] — actorIsSelf: 근무자 본인이 쓴 것 */
function classifyWaitingChange(before, after, actorIsSelf = false) {
  const out = [];
  const row = after || before || {};
  const name = norm(row.name) || norm(row.uid) || "-";
  if (!before && after) {
    const src = norm(after.source);
    // 관리자가 이름으로 직접 넣은 대기(+대기)만 — 출근·교대·좌석 비우기로 생긴 행은 다른 기록이 있다
    if (!actorIsSelf && !src.startsWith("seat") && !src.startsWith("rotation") && !norm(after.uid)) {
      out.push({kind: "wait_add", text: `대기 추가: ${name}`, names: [name]});
    }
    return out;
  }
  if (!before || !after || actorIsSelf) return out;
  if ((before.blockChecked === true) !== (after.blockChecked === true)) {
    out.push({kind: "block", text: after.blockChecked === true ? `BLOCK: ${name}` : `BLOCK 해제: ${name}`, names: [name]});
  }
  if ((before.preShift === true) !== (after.preShift === true)) {
    out.push({kind: "pre_shift", text: after.preShift === true ? `근무 전으로: ${name}` : `근무 시작: ${name}`, names: [name]});
  }
  return out;
}

/** dealer_attendance 변경 (운영자가 남의 문서를 바꾼 경우만) → [{kind, text, names}] */
function classifyAttendanceChange(before, after) {
  const out = [];
  if (!before || !after) return out;
  const name = norm(after.name) || norm(after.nickname) || norm(after.email) || norm(after.uid) || "-";
  if (norm(after.status) === "checked_out" && norm(before.status) !== "checked_out") {
    out.push({kind: "force_checkout", text: `강제 퇴근: ${name}`, names: [name]});
  }
  const ib = toMs(before.checkedInAt);
  const ia = toMs(after.checkedInAt);
  if (ib && ia && ib !== ia) {
    out.push({kind: "checkin_edit", text: `출근 시각 수정: ${name} ${hhmm(ib)} → ${hhmm(ia)}`, names: [name]});
  }
  const ob = toMs(before.checkedOutAt);
  const oa = toMs(after.checkedOutAt);
  if (ob && oa && ob !== oa) {
    out.push({kind: "checkout_edit", text: `퇴근 시각 수정: ${name} ${hhmm(ob)} → ${hhmm(oa)}`, names: [name]});
  }
  return out;
}

/* ---------------- 트리거 ---------------- */

const nameCache = new Map();
const NAME_CACHE_MS = 10 * 60 * 1000;

function isServerEvent(event) {
  const type = norm(event.authType);
  const uid = norm(event.authId);
  return type === "service_account" || type === "system" || uid.includes("@");
}

async function resolveActor(db, event) {
  if (isServerEvent(event)) return SERVER;
  const uid = norm(event.authId);
  if (!uid) return null; // 쓴 사람을 알 수 없음 — 남기지 않는다
  const hit = nameCache.get(uid);
  if (hit && Date.now() - hit.at < NAME_CACHE_MS) return {uid, name: hit.name, server: false};
  let name = "";
  try {
    const snap = await db.doc(`users/${uid}`).get();
    const d = snap.exists ? snap.data() || {} : {};
    name = norm(d.nickname) || norm(d.displayName) || norm(d.name) || norm(d.email).split("@")[0];
  } catch (_) {
    /* 이름 없이 uid 만 남긴다 */
  }
  name = name || uid.slice(0, 8);
  nameCache.set(uid, {name, at: Date.now()});
  return {uid, name, server: false};
}

async function writeEntries(db, event, tid, entries, actor, extra = {}) {
  if (!entries.length || !tid) return;
  // 지우는 이벤트면 대회가 삭제 중(purging)이거나 이미 없는지 본다 — 브라우저로 대회를 지울 때 Seat·대기
  // 하나하나가 「삭제」 기록으로 남아, 지운 대회 아래에 ops_audit 가 다시 생기던 것 막음
  if (event.data?.before?.exists && !event.data?.after?.exists) {
    const tSnap = await db.doc(`tournaments/${tid}`).get();
    if (!tSnap.exists || tSnap.get("purging") === true) return;
  }
  const at = Date.parse(event.time) || Date.now();
  const batch = db.batch();
  entries.forEach((e, i) => {
    // event.id 로 문서 id 를 정해 트리거 재시도 때 중복 기록이 생기지 않게
    batch.set(db.doc(`tournaments/${tid}/ops_audit/${norm(event.id) || at}_${i}`), {
      at,
      kind: e.kind,
      text: e.text,
      names: e.names || [],
      byUid: actor.uid,
      byName: actor.name,
      byServer: actor.server === true,
      ...extra
    });
  });
  try {
    await batch.commit();
  } catch (err) {
    console.error("[opsAudit] write failed", tid, err?.message || err);
  }
}

const dataOf = (snap) => (snap && snap.exists ? snap.data() || {} : null);

function buildOpsAuditTriggers({region}) {
  const db = () => getFirestore();

  const auditGlobalSeats = onDocumentWrittenWithAuthContext(
    {document: "tournaments/{tid}/global_seats/{seatDocId}", region},
    async (event) => {
      const before = dataOf(event.data?.before);
      const after = dataOf(event.data?.after);
      let entries = classifySeatChange(before, after, event.params.seatDocId);
      if (!entries.length) return;
      const actor = await resolveActor(db(), event);
      if (!actor) return;
      if (actor.server) entries = entries.filter((e) => e.kind === "swap_finalize");
      const d = after || before || {};
      await writeEntries(db(), event, event.params.tid, entries, actor, {
        seatId: norm(d.seatId) || event.params.seatDocId
      });
    }
  );

  const auditGlobalWaiting = onDocumentWrittenWithAuthContext(
    {document: "tournaments/{tid}/global_waiting/{entryId}", region},
    async (event) => {
      if (isServerEvent(event)) return;
      const before = dataOf(event.data?.before);
      const after = dataOf(event.data?.after);
      const rowUid = norm((after || before || {}).uid);
      const actorIsSelf = !!rowUid && rowUid === norm(event.authId);
      const entries = classifyWaitingChange(before, after, actorIsSelf);
      if (!entries.length) return;
      const actor = await resolveActor(db(), event);
      if (!actor) return;
      await writeEntries(db(), event, event.params.tid, entries, actor);
    }
  );

  const auditDealerAttendance = onDocumentWrittenWithAuthContext(
    {document: "dealer_attendance/{docId}", region},
    async (event) => {
      if (isServerEvent(event)) return;
      const [tidFromId, uidFromId] = String(event.params.docId).split("__");
      // 근무자 본인의 출퇴근은 남기지 않는다 — 운영자가 남의 기록을 바꾼 것만
      if (!norm(event.authId) || norm(event.authId) === norm(uidFromId)) return;
      const before = dataOf(event.data?.before);
      const after = dataOf(event.data?.after);
      const entries = classifyAttendanceChange(before, after);
      if (!entries.length) return;
      const actor = await resolveActor(db(), event);
      if (!actor) return;
      const tid = norm(after?.tournamentId) || norm(tidFromId);
      await writeEntries(db(), event, tid, entries, actor);
    }
  );

  return {auditGlobalSeats, auditGlobalWaiting, auditDealerAttendance};
}

/** 매일 정리 — 대회별 RETENTION_DAYS 지난 기록 삭제 */
async function pruneOpsAudit(db, now = Date.now()) {
  const cutoff = now - RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const tournaments = await db.collection("tournaments").get();
  let deleted = 0;
  for (const t of tournaments.docs) {
    for (let round = 0; round < 20; round += 1) {
      const snap = await db.collection(`tournaments/${t.id}/ops_audit`).where("at", "<", cutoff).limit(400).get();
      if (snap.empty) break;
      const batch = db.batch();
      snap.docs.forEach((d) => batch.delete(d.ref));
      await batch.commit();
      deleted += snap.size;
      if (snap.size < 400) break;
    }
  }
  return deleted;
}

module.exports = {
  buildOpsAuditTriggers,
  pruneOpsAudit,
  classifySeatChange,
  classifyWaitingChange,
  classifyAttendanceChange,
  RETENTION_DAYS
};
