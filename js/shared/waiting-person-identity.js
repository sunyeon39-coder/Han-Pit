/** 대기·좌석 사람 맞추기 — uid·email·이름으로 같은 사람인지, 이미 앉아 있는지, 대기에 이미 있는지 (tournament-waiting-queue.js 에서 분리) */


function isEmptySeatPerson(name = "") {
  const v = String(name || "").trim();
  return !v || v === "비어있음";
}

/** global_seats 점유자 식별 — uid·email·이름(표시명) */
export function buildSeatedIdentitySet(seats = []) {
  const set = new Set();
  for (const s of seats || []) {
    if (isEmptySeatPerson(s?.person)) continue;
    const uid = String(s?.personUid || "").trim();
    const email = String(s?.personEmail || "").trim().toLowerCase();
    const name = String(s?.person || "").trim();
    if (uid) set.add(`uid:${uid}`);
    if (email) set.add(`email:${email}`);
    if (name) set.add(`name:${name}`);
  }
  return set;
}

export function getWaitingRowJoinMs(row = {}) {
  const keys = ["joinedAt", "createdAt", "joinedAtServer", "addedAt", "carryStartedAt"];
  for (const key of keys) {
    const ms = Number(row?.[key] || 0);
    if (ms > 0) return ms;
  }
  return 0;
}

export function findGlobalWaitingRowForUid(globalWaiting = [], tournamentId = "", uid = "") {
  const safeUid = String(uid || "").trim();
  const tid = String(tournamentId || "").trim();
  if (!safeUid || !tid) return null;
  for (const w of globalWaiting || []) {
    if (String(w?.uid || "").trim() !== safeUid) continue;
    if (!waitingRowBelongsToTournament(w, tid)) continue;
    return w;
  }
  return null;
}

/** global_waiting 에 대기 행이 있으면 출석 stale 리셋·대기열 제거 대상 아님 (joinedAt 운영일과 무관) */
export function hasFreshGlobalWaitingForUid(
  globalWaiting = [],
  tournamentId = "",
  uid = "",
  _nowMs = Date.now()
) {
  return !!findGlobalWaitingRowForUid(globalWaiting, tournamentId, uid);
}

/** 대기·좌석·출석 간 동일 인물 판정 — 양쪽 uid 가 있으면 uid 만, 없으면 email·이름 순 */
export function personIdentityMatches(left = {}, right = {}) {
  const lUid = String(left.uid || left.personUid || "").trim();
  const rUid = String(right.uid || right.personUid || "").trim();
  const lEmail = String(left.email || left.personEmail || "")
    .trim()
    .toLowerCase();
  const rEmail = String(right.email || right.personEmail || "")
    .trim()
    .toLowerCase();
  const lName = String(left.name || left.nickname || left.person || "").trim();
  const rName = String(right.name || right.nickname || right.person || "").trim();

  if (lUid && rUid) return lUid === rUid;
  if (lEmail && rEmail) return lEmail === rEmail;
  if (lName && rName) return lName === rName;
  return false;
}

/**
 * 좌석 점유 판정 — 대기열에서 "이미 배치된 사람" 을 숨기는 용도.
 * personIdentityMatches 는 양쪽 uid 가 다르면 이름이 같아도 즉시 false 를 반환한다.
 * 좌석 personUid 가 비었거나(수동 좌석) 옛 점유자 uid 로 남아 있으면, 같은 사람이
 * 대기+배치에 동시에 보이는 사고가 난다. 여기서는 uid·email·이름 중 하나라도
 * 일치하면 "배치됨" 으로 본다(단락 없이 OR). 표시명이 완전히 동일한 서로 다른
 * 딜러는 한쪽이 배치돼 있으면 대기에서 가려질 수 있으나, 운영상 그 편이 안전하다.
 *
 * incomingPerson(스왑 확정 대기 중, 0~10분)도 "이미 배치됨"으로 본다 — 실제 occupant는
 * finalize 전까지 안 바뀌지만, 그 사람은 이미 배치확인이 끝나 곧 그 자리로 옮겨갈 예정이라
 * 대기열에 다시 보이면 안 된다. 이걸 놓치면(실제 person 필드만 봤을 때) 출석부 기반 자동
 * 복구(healMissingWaitingFromAttendance)가 "이 사람 대기열에 없네?" 하고 착각해 confirm으로
 * 방금 지운 대기 문서를 몇 초 뒤 다시 만들어내는 원인이 된다.
 */
export function isPersonSeatedInGlobalSeats(seats = [], person = {}) {
  const uid = String(person?.uid || person?.personUid || "").trim();
  const email = String(person?.email || person?.personEmail || "").trim().toLowerCase();
  const name = String(person?.name || person?.nickname || person?.person || "").trim();
  if (!uid && !email && !name) return false;
  for (const s of seats || []) {
    if (!isEmptySeatPerson(s?.person)) {
      const sUid = String(s?.personUid || s?.uid || "").trim();
      const sEmail = String(s?.personEmail || s?.email || "").trim().toLowerCase();
      const sName = String(s?.person || s?.name || s?.nickname || "").trim();
      if (uid && sUid && uid === sUid) return true;
      if (email && sEmail && email === sEmail) return true;
      if (name && sName && name === sName) return true;
    }
    const incomingName = String(s?.incomingPerson || "").trim();
    if (!isEmptySeatPerson(incomingName)) {
      const iUid = String(s?.incomingPersonUid || "").trim();
      const iEmail = String(s?.incomingPersonEmail || "").trim().toLowerCase();
      if (uid && iUid && uid === iUid) return true;
      if (email && iEmail && email === iEmail) return true;
      if (name && incomingName === name) return true;
    }
  }
  return false;
}

export function isPersonSeatedInIdentitySet(set, person = {}) {
  const seated = set instanceof Set ? set : new Set();
  const uid = String(person.uid || "").trim();
  const email = String(person.email || "").trim().toLowerCase();
  const name = String(person.name || person.nickname || "").trim();
  if (uid && seated.has(`uid:${uid}`)) return true;
  if (email && seated.has(`email:${email}`)) return true;
  if (name && seated.has(`name:${name}`)) return true;
  return false;
}

export function personExistsInGlobalWaiting(globalWaiting = [], tournamentId = "", person = {}) {
  const tid = String(tournamentId || "").trim();
  if (!tid) return false;
  const uid = String(person?.uid || "").trim();
  const email = String(person?.email || "").trim();
  const name = String(person?.name || person?.nickname || "").trim();
  for (const w of globalWaiting || []) {
    if (!waitingRowBelongsToTournament(w, tid)) continue;
    const wUid = String(w?.uid || "").trim();
    const wEmail = String(w?.email || "").trim();
    const wName = String(w?.name || "").trim();
    if (uid && wUid && uid === wUid) return true;
    if (email && wEmail && email === wEmail) return true;
    if (name && wName && name === wName) return true;
  }
  return false;
}

export function waitingPersonIdentityKey(row = {}) {
  const uid = String(row?.uid || "").trim();
  const email = String(row?.email || "").trim().toLowerCase();
  const name = String(row?.name || row?.nickname || "").trim();
  if (uid) return `uid:${uid}`;
  if (email) return `email:${email}`;
  if (name) return `name:${name}`;
  return "";
}


/** global_waiting 행 — tournamentId 없는 레거시 데이터도 현재 대회에 포함 */
export function waitingRowBelongsToTournament(row = {}, tournamentId = "") {
  const tid = String(tournamentId || "").trim();
  if (!tid) return false;
  const wTid = String(row?.tournamentId || "").trim();
  if (!wTid) return true;
  return wTid === tid;
}
