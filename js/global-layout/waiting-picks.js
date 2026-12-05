import { auth, db } from "../firebase.js";
import {
  doc,
  deleteField,
  getDoc,
  getDocFromServer,
  setDoc
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { canUseTournamentOps, isSystemAdminEmail, normalizeUserProfile } from "../shared/auth-helpers.js";
import { isValidLayoutAccentColor, resolveLayoutAccentColor } from "../shared/layout-operator-colors.js";
import { GL } from "./state.js";
import { escapeHtml } from "./utils.js";
import { flushOptimisticGlobalLayoutUi } from "./optimistic-seat-mutation.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import { releaseStuckGlobalLayoutMutationFlags } from "./layout-mutation-guard.js";
import { runSerializedGlobalWaitingWrite } from "./global-waiting-write-lock.js";
import { operatorPicksDocRef } from "../shared/tournament-waiting-queue.js";
import { GL_SESSION_ID } from "./session-id.js";

const WAITING_REF = () => operatorPicksDocRef(db, GL.tournamentId);

/**
 * operatorPicks 맵의 uid 항목 하나만 바꾸는 setDoc(merge) 페이로드.
 * setDoc 은 `"operatorPicks.<uid>"` 같은 점 표기 키를 중첩 경로가 아니라 "글자 그대로의 필드명"으로
 * 저장한다(updateDoc 만 경로로 해석) — 예전 코드가 그렇게 써서 선택 표시가 operatorPicks 맵에
 * 들어가지 않아 다른 운영자 화면에 안 보였고, 문서엔 점이 든 최상위 필드만 쌓였다.
 * 중첩 객체로 쓰고, 예전 방식으로 생긴 최상위 필드도 같이 지운다.
 */
function operatorPickPatch(uid, value) {
  return {
    operatorPicks: { [uid]: value },
    [`operatorPicks.${uid}`]: deleteField()
  };
}

/** ops 없는 uid · waitingId 없는 항목 제거 */
const deniedOperatorPickUids = new Set();

function sanitizeOperatorPicksMap(raw = {}) {
  const picks = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
  for (const [uid, pick] of Object.entries(picks)) {
    if (!pick || typeof pick !== "object") {
      delete picks[uid];
      continue;
    }
    if (!String(pick.waitingId || "").trim()) delete picks[uid];
    else if (deniedOperatorPickUids.has(uid)) delete picks[uid];
  }
  return picks;
}

export function applyOperatorPicksFromDoc(data = {}, meta = {}) {
  if (meta.fromCache === true && meta.hasPendingWrites !== true) {
    return;
  }

  const raw = data?.operatorPicks;
  const picks =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? sanitizeOperatorPicksMap(raw)
      : {};

  const myUid = String(GL.currentUser?.uid || auth.currentUser?.uid || "").trim();
  if (myUid && !canManageGlobalLayoutOps()) {
    // 문서에 내 항목이 실제로 있을 때만 지운다 — 예전엔 근무자 화면 전원이 이 문서가 바뀔 때마다
    // (운영자가 대기자를 고를 때마다) 삭제 쓰기를 보내, 같은 문서에 쓰기가 몰리고 그 쓰기가 다시
    // 스냅샷을 불러 반복되는 원인이었다.
    const hadMine = Boolean(raw && typeof raw === "object" && raw[myUid]);
    delete picks[myUid];
    if (hadMine) void clearOperatorPickForUid(myUid);
  }

  GL.operatorPicks = picks;
  syncSelectedWaitingFromMyOperatorPick();
}

/** IndexedDB 캐시 무시 — 서버 operatorPicks 로 UI 동기화 */
export async function refreshOperatorPicksFromServer() {
  try {
    let snap = null;
    try {
      snap = await getDocFromServer(WAITING_REF());
    } catch {
      snap = await getDoc(WAITING_REF());
    }
    applyOperatorPicksFromDoc(snap?.exists() ? snap.data() || {} : {}, { fromCache: false });
  } catch (err) {
    console.warn("refreshOperatorPicksFromServer:", err?.code || err);
  }
}

/** tournaments/{tid}/global_waiting_meta/operatorPicks.operatorPicks — ops 권한 없는 uid 자동 삭제 */
export async function pruneOperatorPicksWithoutOps() {
  if (!canManageGlobalLayoutOps() && !GL.opsServerVerified) return;

  let snap = null;
  try {
    snap = await getDocFromServer(WAITING_REF());
  } catch {
    try {
      snap = await getDoc(WAITING_REF());
    } catch (err) {
      console.warn("pruneOperatorPicksWithoutOps read:", err?.code || err);
      return;
    }
  }

  if (!snap?.exists()) {
    GL.operatorPicks = {};
    return;
  }

  const data = snap.data() || {};
  const picks = data.operatorPicks;
  if (!picks || typeof picks !== "object" || Array.isArray(picks)) {
    applyOperatorPicksFromDoc(data, { fromCache: false });
    return;
  }

  const staleUids = [];
  const tid = String(GL.tournamentId || "").trim();

  for (const [uid, pick] of Object.entries(picks)) {
    if (!uid || !pick || typeof pick !== "object") {
      staleUids.push(uid);
      continue;
    }
    if (!String(pick.waitingId || "").trim()) {
      staleUids.push(uid);
      continue;
    }

    let userSnap = null;
    try {
      userSnap = await getDocFromServer(doc(db, "users", uid));
    } catch {
      try {
        userSnap = await getDoc(doc(db, "users", uid));
      } catch {
        userSnap = null;
      }
    }

    if (!userSnap?.exists()) {
      staleUids.push(uid);
      continue;
    }

    const raw = userSnap.data() || {};
    const email = String(raw.email || "").trim();
    const profile = normalizeUserProfile(raw, email);
    const pickTid = String(pick.tournamentId || "").trim();
    const canOps =
      isSystemAdminEmail(email) ||
      (tid && pickTid && pickTid !== tid
        ? canUseTournamentOps(email, profile, pickTid)
        : canUseTournamentOps(email, profile, tid || pickTid));

    if (!canOps) staleUids.push(uid);
  }

  if (staleUids.length) {
    const patch = {};
    for (const uid of staleUids) {
      if (!uid) continue;
      patch.operatorPicks = { ...(patch.operatorPicks || {}), [uid]: deleteField() };
      patch[`operatorPicks.${uid}`] = deleteField();
      deniedOperatorPickUids.add(uid);
    }
    try {
      await runSerializedGlobalWaitingWrite(() => setDoc(WAITING_REF(), patch, { merge: true }));
    } catch (err) {
      console.warn("pruneOperatorPicksWithoutOps write:", err?.code || err);
    }
    for (const uid of staleUids) {
      if (GL.operatorPicks?.[uid]) {
        const next = { ...(GL.operatorPicks || {}) };
        delete next[uid];
        GL.operatorPicks = next;
      }
    }
  }

  const nextPicks = { ...picks };
  for (const uid of staleUids) {
    delete nextPicks[uid];
  }

  applyOperatorPicksFromDoc({ ...data, operatorPicks: nextPicks }, { fromCache: false });
}

export function getOperatorDisplayName(profile = {}, user = null) {
  const nick = String(profile?.nickname || "").trim();
  if (nick) return nick;
  const dn = String(user?.displayName || "").trim();
  if (dn) return dn;
  const em = String(user?.email || profile?.email || "").trim();
  if (em) {
    const local = em.split("@")[0];
    if (local) return local;
  }
  const uid = String(user?.uid || "").trim();
  return uid ? uid.slice(0, 8) : "운영";
}

export async function clearOperatorPickForUid(uid = "") {
  const id = String(uid || "").trim();
  if (!id) return;
  deniedOperatorPickUids.add(id);
  try {
    await runSerializedGlobalWaitingWrite(() =>
      setDoc(WAITING_REF(), operatorPickPatch(id, deleteField()), { merge: true })
    );
  } catch (err) {
    console.warn("clearOperatorPickForUid:", err?.code || err);
  }
  if (GL.operatorPicks?.[id]) {
    const next = { ...(GL.operatorPicks || {}) };
    delete next[id];
    GL.operatorPicks = next;
  }
}

/** Firestore operatorPicks 와 패널 selectedWaitingId 를 맞춤 (한 번만 눌러도 배치 가능) */
export function syncSelectedWaitingFromMyOperatorPick() {
  const myUid = String(GL.currentUser?.uid || auth.currentUser?.uid || "").trim();
  if (!myUid) return;
  const mine = GL.operatorPicks?.[myUid];
  const pickWid = mine?.waitingId ? String(mine.waitingId).trim() : "";
  const cur = String(GL.selectedWaitingId || "").trim();
  // 같은 계정의 다른 창이 고른 대기자는 이 창의 선택으로 가져오지 않는다 — 가져오면
  // 이 창 선택과 다른 창 선택이 각각 "내 선택"(금색)으로 두 줄이 칠해졌다.
  if (pickWid && !cur && !isPickFromOtherWindow(mine)) {
    GL.selectedWaitingId = pickWid;
  }
}

/** Firestore 반영 전 로컬에 내 선택을 즉시 표시 */
export function applyOptimisticMyWaitingPick(waitingId = "") {
  const uid = String(GL.currentUser?.uid || auth.currentUser?.uid || "").trim();
  if (!uid || !canManageGlobalLayoutOps()) return;
  const wid = String(waitingId || "").trim();
  if (!wid) {
    const next = { ...(GL.operatorPicks || {}) };
    delete next[uid];
    GL.operatorPicks = next;
    return;
  }
  GL.operatorPicks = {
    ...(GL.operatorPicks || {}),
    [uid]: {
      waitingId: wid,
      tournamentId: String(GL.tournamentId || "").trim(),
      displayName: getOperatorDisplayName(GL.userProfile, GL.currentUser),
      color: GL.layoutAccentColor,
      sessionId: GL_SESSION_ID,
      updatedAt: Date.now()
    }
  };
}

/** 대기 행 선택 — 같은 행을 다시 누르면 선택 해제 */
export function setWaitingRowSelection(waitingId = "") {
  releaseStuckGlobalLayoutMutationFlags();

  const wid = String(waitingId || "").trim();
  const cur = String(GL.selectedWaitingId || "").trim();

  if (!wid || cur === wid) {
    GL.selectedWaitingId = "";
    applyOptimisticMyWaitingPick("");
    flushOptimisticGlobalLayoutUi();
    void syncMyWaitingPick("");
    return;
  }

  GL.selectedWaitingId = wid;
  if (GL.selectedSeatIds?.clear) GL.selectedSeatIds.clear();
  applyOptimisticMyWaitingPick(wid);
  flushOptimisticGlobalLayoutUi();
  void syncMyWaitingPick(wid);
}

/**
 * 다른 운영자가 문서에 올린 이름·색을 화면에 쓰기 전에 정리 — 찜 표시(operatorPicks)와
 * 임시 배치 표시(remote-staged-seats.js)가 같은 규칙을 쓰게 한 곳에 둔다.
 * 색은 inline style 로 들어가므로 #RRGGBB 만 허용한다.
 */
export function normalizeOperatorIdentity(uid = "", entry = {}) {
  const id = String(uid || "").trim();
  const displayName = String(entry?.displayName || "").trim().slice(0, 40) || id.slice(0, 6) || "운영";
  const rawColor = String(entry?.color || "").trim();
  const color = isValidLayoutAccentColor(rawColor) ? rawColor : resolveLayoutAccentColor({}, id);
  return { displayName, color };
}

/** 내 계정 항목인데 다른 창(세션)이 쓴 것 — sessionId 없는 예전 항목은 이 창 것으로 본다 */
function isPickFromOtherWindow(pick) {
  const sid = String(pick?.sessionId || "").trim();
  return Boolean(sid) && sid !== GL_SESSION_ID;
}

export function getActiveOperatorPicks() {
  const tid = String(GL.tournamentId || "").trim();
  const myUid = String(GL.currentUser?.uid || auth.currentUser?.uid || "").trim();
  const list = [];

  for (const [uid, pick] of Object.entries(GL.operatorPicks || {})) {
    if (!pick || typeof pick !== "object") continue;
    if (deniedOperatorPickUids.has(uid)) continue;
    const waitingId = String(pick.waitingId || "").trim();
    if (!waitingId) continue;
    const pickTid = String(pick.tournamentId || "").trim();
    if (pickTid && tid && pickTid !== tid) continue;
    const { displayName, color } = normalizeOperatorIdentity(uid, pick);
    list.push({
      uid,
      waitingId,
      displayName,
      color,
      isSelf: uid === myUid,
      isOtherWindow: uid === myUid && isPickFromOtherWindow(pick)
    });
  }

  return list;
}

export function getWaitingRowPickState(waitingId = "") {
  const wid = String(waitingId || "").trim();
  const myUid = String(GL.currentUser?.uid || "").trim();
  const onRow = getActiveOperatorPicks().filter((p) => p.waitingId === wid);
  const selfPick = onRow.find((p) => p.uid === myUid && !p.isOtherWindow);
  const otherWindowPick = onRow.find((p) => p.uid === myUid && p.isOtherWindow) || null;
  const others = onRow.filter((p) => p.uid !== myUid);
  const primary = selfPick || others[0] || null;

  return {
    selfPick,
    otherWindowPick,
    others,
    primaryColor: primary?.color || GL.layoutAccentColor || "#4DA3FF",
    hasRemote: others.length > 0
  };
}

export function buildOperatorLegendHtml() {
  if (!canManageGlobalLayoutOps()) return "";
  const picks = getActiveOperatorPicks();
  if (!picks.length) return "";

  const chips = picks
    .map((p) => {
      const label = p.isOtherWindow
        ? `${escapeHtml(p.displayName)} (내 다른 창)`
        : p.isSelf
          ? `${escapeHtml(p.displayName)} (나)`
          : escapeHtml(p.displayName);
      return `<span class="gl-operator-chip" style="--op-color:${escapeHtml(p.color)}" title="대기 선택 중">${label}</span>`;
    })
    .join("");

  return `
    <div class="gl-operator-legend" aria-label="운영자 선택 표시">
      <span class="gl-operator-legend-title">운영 선택</span>
      ${chips}
    </div>
  `;
}

/**
 * 운영자 배지 — 좁은 대기 행에서 "김종욱 배치ㅈ"처럼 뒤가 잘리지 않게, 이름만 말줄임하고
 * "선택"/"배치" 같은 뒷말은 항상 보이게 나눠 그린다. 전체 문구는 title(마우스 올림)로.
 */
export function buildOperatorBadgeHtml({ name = "", suffix = "", color = "", extraClass = "" } = {}) {
  const full = `${name} ${suffix}`.trim();
  return `<span class="wait-pick-badge wait-pick-badge--split ${escapeHtml(extraClass)}" style="--pick-color:${escapeHtml(color)}" title="${escapeHtml(full)}"><span class="wait-pick-badge__name">${escapeHtml(name)}</span><span class="wait-pick-badge__suffix">${escapeHtml(suffix)}</span></span>`;
}

export function buildWaitingPickBadgesHtml(waitingId = "") {
  const { selfPick, otherWindowPick, others } = getWaitingRowPickState(waitingId);
  const parts = [];

  if (selfPick) {
    parts.push(
      `<span class="wait-pick-badge wait-pick-badge--self" style="--pick-color:${escapeHtml(selfPick.color)}">내 선택</span>`
    );
  }
  if (otherWindowPick) {
    parts.push(`<span class="wait-pick-badge wait-pick-badge--other-window" title="같은 계정으로 열린 다른 창에서 선택">다른 창</span>`);
  }
  for (const p of others) {
    parts.push(
      buildOperatorBadgeHtml({ name: p.displayName, suffix: "선택", color: p.color })
    );
  }

  return parts.length ? `<span class="wait-pick-badges">${parts.join("")}</span>` : "";
}

export async function syncMyWaitingPick(waitingId = "") {
  const uid = String(GL.currentUser?.uid || auth.currentUser?.uid || "").trim();
  if (!uid || !canManageGlobalLayoutOps()) return;

  const wid = String(waitingId || "").trim();
  applyOptimisticMyWaitingPick(wid);
  try {
    // 좌석 배치/스왑 트랜잭션도 같은 global_waiting_meta/operatorPicks 문서를 건드리므로,
    // 직렬화 큐를 거치지 않으면 두 쓰기가 동시에 부딪혀 트랜잭션이 실패-재시도를 반복해
    // (특히 스왑처럼 트랜잭션이 큰 경우) 체감 지연이 커진다.
    await runSerializedGlobalWaitingWrite(() => {
      if (!wid) {
        return setDoc(WAITING_REF(), operatorPickPatch(uid, deleteField()), { merge: true });
      }
      return setDoc(
        WAITING_REF(),
        operatorPickPatch(uid, {
          waitingId: wid,
          tournamentId: String(GL.tournamentId || "").trim(),
          displayName: getOperatorDisplayName(GL.userProfile, GL.currentUser),
          color: GL.layoutAccentColor,
          sessionId: GL_SESSION_ID,
          updatedAt: Date.now()
        }),
        { merge: true }
      );
    });
  } catch (err) {
    console.warn("syncMyWaitingPick:", err?.code || err);
  }
}

export async function clearMyWaitingPick() {
  await syncMyWaitingPick("");
}

export function waitingRowPickClass(waitingId = "", selected = false) {
  const wid = String(waitingId || "").trim();
  const cur = String(GL.selectedWaitingId || "").trim();
  const isSelected = selected || (wid && cur === wid);
  const { primaryColor, hasRemote, selfPick } = getWaitingRowPickState(waitingId);
  const classes = [];
  // 금색 "내 선택"은 한 줄만 — 이 창의 선택(GL.selectedWaitingId)이 기준, 없을 때만 문서의 내 항목
  if (isSelected || (selfPick && !cur)) classes.push("is-operator-pick-self");
  if (hasRemote) classes.push("has-operator-pick-remote");
  return { classes: classes.join(" "), pickColor: primaryColor, isSelected };
}

/** 문서의 내 선택이 다른 창 것이면 이 창 선택으로 덮어쓴다(없으면 지움). 덮었으면 true */
export async function reclaimMyPickFromOtherWindow() {
  const other = getActiveOperatorPicks().find((p) => p.isOtherWindow);
  if (!other) return false;
  await syncMyWaitingPick(String(GL.selectedWaitingId || "").trim());
  return true;
}
