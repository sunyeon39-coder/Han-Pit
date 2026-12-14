#!/usr/bin/env node
/**
 * 로컬 테스트 환경(Firebase 에뮬레이터)에 샘플 데이터를 넣는다. 실제 서버에는 절대 쓰지 않는다
 * (demo-hanpit 가짜 프로젝트 + 127.0.0.1 에뮬레이터 주소만 사용).
 *
 * 만드는 것
 *  - 테스트 계정: 관리자 1명, 시스템 관리자 1명(앱에 적힌 관리자 이메일, 에뮬레이터 안에만), 딜러 14명 (비밀번호 공통: hanpit-test-only)
 *  - 대회 1개 (TOPIC 포함), 이벤트 카드 2개
 *  - 좌석 16개 (4×4 격자, 6석 근무 중), 대기 5명, 근무 전 1명
 *
 * 사용: 에뮬레이터를 켠 뒤 `npm run emu:seed` (여러 번 실행해도 같은 상태로 덮어쓴다)
 */
import { readFileSync } from "node:fs";
const PROJECT = "demo-hanpit";
const AUTH = "http://127.0.0.1:9099";
const FS = `http://127.0.0.1:8080/v1/projects/${PROJECT}/databases/(default)/documents`;
const PASSWORD = "hanpit-test-only";
const OWNER = { Authorization: "Bearer owner" }; // 에뮬레이터 전용: 보안 규칙 우회

export const TID = "test-tournament";
const REQUIRED_CODE = "TEST1";

const kst = new Date(Date.now() + 9 * 3600 * 1000);
const today = kst.toISOString().slice(0, 10);
const tomorrow = new Date(kst.getTime() + 86400 * 1000).toISOString().slice(0, 10);
const now = Date.now();

/* ---------- Firestore REST 값 변환 ---------- */
function toValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "number") return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === "string") return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toValue) } };
  return { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toValue(x)])) } };
}

async function call(url, init = {}) {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`${init.method || "GET"} ${url} → ${res.status} ${await res.text()}`);
  return res.status === 204 ? null : res.json().catch(() => null);
}

async function setDoc(path, data) {
  const body = { fields: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, toValue(v)])) };
  await call(`${FS}/${path}`, { method: "PATCH", headers: { ...OWNER, "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

/* ---------- 계정 ---------- */
async function createAuthUser({ uid, email, displayName }) {
  await call(`${AUTH}/identitytoolkit.googleapis.com/v1/projects/${PROJECT}/accounts`, {
    method: "POST",
    headers: { ...OWNER, "Content-Type": "application/json" },
    body: JSON.stringify({ localId: uid, email, password: PASSWORD, displayName, emailVerified: true })
  });
}

async function resetEmulators() {
  await call(`http://127.0.0.1:8080/emulator/v1/projects/${PROJECT}/databases/(default)/documents`, { method: "DELETE" });
  await call(`${AUTH}/emulator/v1/projects/${PROJECT}/accounts`, { method: "DELETE" });
}

/* ---------- 데이터 ---------- */
const ADMIN = { uid: "test-admin", email: "admin@hanpit.test", nickname: "테스트관리자" };
// 시스템 관리자(허브 "Access Manage") — 앱·규칙이 코드에 적힌 관리자 이메일로만 판단하므로,
// 그 이메일을 js/app_config.js 에서 읽어 와 에뮬레이터 안에만 테스트 계정을 만든다 (실제 계정과 무관, 이메일을 여기 적지 않음).
const ADMIN_EMAILS = (readFileSync(new URL("../../js/app_config.js", import.meta.url), "utf8").match(/ADMIN_EMAILS\s*=\s*\[([^\]]*)\]/)?.[1] || "")
  .match(/"[^"]+"/g)?.map((x) => JSON.parse(x)) || [];
export const SYSADMIN = { uid: "test-sysadmin", email: String(ADMIN_EMAILS[0] || ""), nickname: "시스템관리" };
const DEALERS = Array.from({ length: 14 }, (_, i) => {
  const n = String(i + 1).padStart(2, "0");
  return { uid: `test-dealer-${n}`, email: `dealer${n}@hanpit.test`, nickname: `딜러${n}` };
});

const EVENTS = [
  { id: "ev-main", title: "MAIN EVENT", start: "11:00", close: "23:00", boxId: "B1" },
  { id: "ev-side", title: "SIDE EVENT", start: "13:00", close: "23:00", boxId: "B1" }
];

// 이 앱에서 allowedEvents(대회 직접 허용)는 곧 "운영 관리자" 권한이다.
// 딜러는 실제처럼 대회 코드(accessCode = requiredCode)로만 들어온다.
function userDoc(u, role) {
  return {
    uid: u.uid,
    email: u.email,
    nickname: u.nickname,
    name: u.nickname,
    role,
    accessCode: REQUIRED_CODE,
    allowedEvents: role === "admin" ? { [TID]: true } : {},
    createdAt: now,
    updatedAt: now
  };
}

async function main() {
  await resetEmulators();

  const sys = SYSADMIN.email ? [SYSADMIN] : [];
  for (const u of [ADMIN, ...sys, ...DEALERS]) await createAuthUser({ uid: u.uid, email: u.email, displayName: u.nickname });
  await setDoc(`users/${ADMIN.uid}`, userDoc(ADMIN, "admin"));
  for (const u of sys) await setDoc(`users/${u.uid}`, userDoc(u, "admin"));
  for (const d of DEALERS) await setDoc(`users/${d.uid}`, userDoc(d, "user"));

  await setDoc(`tournaments/${TID}`, {
    name: "테스트 대회",
    logoText: "TEST",
    requiredCode: REQUIRED_CODE,
    startDate: today,
    endDate: tomorrow,
    topicText: "로컬 테스트 환경입니다. 실제 데이터와 무관합니다.",
    createdAt: now
  });

  for (const e of EVENTS) {
    await setDoc(`tournaments/${TID}/events/${e.id}`, { ...e, cardId: e.id, date: today, tournamentId: TID, createdAt: now });
  }

  // 좌석 16개: 4×4 격자 · 앞 6석은 딜러01~06 근무 중
  const SEAT_W = 108 + 14;
  const SEAT_H = 78 + 8;
  for (let i = 0; i < 16; i++) {
    const ev = i < 8 ? EVENTS[0] : EVENTS[1];
    const seatId = `seat_t${String(i + 1).padStart(2, "0")}`;
    const docId = `${ev.id}__${ev.boxId}__${seatId}`;
    const dealer = i < 6 ? DEALERS[i] : null;
    await setDoc(`tournaments/${TID}/global_seats/${docId}`, {
      seatId,
      label: String(i + 1),
      no: i + 1,
      order: i + 1,
      x: 25 + (i % 4) * SEAT_W,
      y: 25 + Math.floor(i / 4) * SEAT_H,
      person: dealer ? dealer.nickname : "비어있음",
      personUid: dealer ? dealer.uid : "",
      personEmail: dealer ? dealer.email : "",
      seatedAt: dealer ? now - (10 + i * 3) * 60 * 1000 : null,
      status: dealer ? "occupied" : "empty",
      tournamentId: TID,
      mappedEventId: ev.id,
      currentEventId: ev.id,
      boxId: ev.boxId,
      sourceLayoutDocId: `${ev.id}__${ev.boxId}`
    });
    if (dealer) {
      await setDoc(`dealer_attendance/${TID}__${dealer.uid}`, {
        uid: dealer.uid,
        email: dealer.email,
        nickname: dealer.nickname,
        tournamentId: TID,
        status: "assigned",
        checkedInAt: now - 60 * 60 * 1000,
        checkedOutAt: null,
        statusChangedAt: now - 30 * 60 * 1000,
        currentEventId: ev.id,
        currentBoxId: ev.boxId,
        currentSeatId: seatId,
        currentSeatLabel: String(i + 1)
      });
    }
  }

  // 대기 5명(딜러07~11) + 근무 전 1명(딜러12). 딜러13·14 는 미출근
  for (let i = 6; i < 12; i++) {
    const d = DEALERS[i];
    const joined = now - (20 - i) * 60 * 1000;
    const preShift = i === 11;
    await setDoc(`tournaments/${TID}/global_waiting/w_${d.uid}`, {
      id: `w_${d.uid}`,
      uid: d.uid,
      email: d.email,
      name: d.nickname,
      addedAt: joined,
      joinedAt: joined,
      createdAt: joined,
      source: "checkin",
      tournamentId: TID,
      preShift,
      preShiftAt: preShift ? joined : null,
      blockChecked: false,
      blockCheckedAt: null,
      blockAccumulatedMs: 0
    });
    await setDoc(`dealer_attendance/${TID}__${d.uid}`, {
      uid: d.uid,
      email: d.email,
      nickname: d.nickname,
      tournamentId: TID,
      status: "waiting",
      checkedInAt: joined,
      checkedOutAt: null,
      statusChangedAt: joined,
      currentEventId: "",
      currentBoxId: "",
      currentSeatId: "",
      currentSeatLabel: ""
    });
  }

  console.log(`샘플 데이터 완료 — 대회 ${TID}, 좌석 16 (근무 6), 대기 5, 근무 전 1`);
  console.log(`관리자: ${ADMIN.email} · 딜러: dealer01@hanpit.test ~ dealer14@hanpit.test · 비밀번호 ${PASSWORD}`);
}

main().catch((err) => {
  console.error("seed 실패 — 에뮬레이터가 켜져 있는지 확인하세요 (npm run emu):", err.message);
  process.exit(1);
});
