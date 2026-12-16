/**
 * 로테이션 체인 설정 — tournaments/{tid}/global_waiting_meta/rotationChains 구독·저장,
 * 체인/Seat 블락, 체인 만들기·합치기·빼기 (rotation-chain.js 에서 분리)
 */
import { db } from "../firebase.js";
import {
  doc,
  onSnapshot,
  serverTimestamp,
  setDoc
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { GL } from "./state.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";

export const ROTATION_CONFIG_DOC = "rotationChains";

function configRef(tid) {
  return doc(db, "tournaments", String(tid || "").trim(), "global_waiting_meta", ROTATION_CONFIG_DOC);
}

/* ---------------- 설정 구독 ---------------- */

let unsub = null;
let watchTid = "";

export function getRotationConfig() {
  const c = GL.rotationConfig;
  return c && typeof c === "object" ? c : { enabled: false, chains: {}, blockedSeats: {} };
}

export function watchRotationChains(tid, onChange) {
  const next = String(tid || "").trim();
  if (unsub && watchTid === next) return stopRotationChainWatch;
  stopRotationChainWatch();
  watchTid = next;
  GL.rotationConfig = { enabled: false, chains: {}, blockedSeats: {} };
  if (!next) return stopRotationChainWatch;
  unsub = onSnapshot(
    configRef(next),
    (snap) => {
      const data = snap.exists() ? snap.data() || {} : {};
      GL.rotationConfig = {
        enabled: data.enabled === true,
        chains: data.chains && typeof data.chains === "object" ? data.chains : {},
        blockedSeats: data.blockedSeats && typeof data.blockedSeats === "object" ? data.blockedSeats : {}
      };
      onChange?.();
    },
    (err) => console.warn("rotation chain watch:", err?.code || err)
  );
  return stopRotationChainWatch;
}

export function stopRotationChainWatch() {
  if (unsub) unsub();
  unsub = null;
  watchTid = "";
}

export async function saveRotationConfig(config) {
  const tid = String(GL.tournamentId || "").trim();
  if (!tid || !canManageGlobalLayoutOps()) throw new Error("not_allowed");
  await setDoc(configRef(tid), {
    enabled: config.enabled === true,
    chains: config.chains || {},
    blockedSeats: config.blockedSeats || {},
    updatedAt: Date.now(),
    updatedAtServer: serverTimestamp()
  });
}

/* ---------------- 체인 블락 ----------------
 * 지금 안 쓰는 체인 테이블 — 교대 추천(빈 Seat 채우기 포함)에서 빠지고 밀어내기도 하지 않는다.
 * 쓸 때 블락을 풀면 다시 체인으로 돈다. chains[id].blocked = true */

/** 블락된 Seat ID 들 — 블락된 체인의 Seat + 체인 없이 따로 블락한 Seat (밀어내기 켜짐/꺼짐과 무관) */
export function getBlockedSeatIds() {
  const out = new Set();
  const cfg = getRotationConfig();
  for (const [sid, on] of Object.entries(cfg.blockedSeats || {})) if (on === true) out.add(String(sid).trim());
  for (const ch of Object.values(cfg.chains || {})) {
    if (ch?.blocked !== true) continue;
    for (const sid of ch.seatIds || []) out.add(String(sid || "").trim());
  }
  return out;
}

/** 체인 없는 Seat 하나 블락/해제 */
export async function setSeatBlocked(seatId, on) {
  const sid = String(seatId || "").trim();
  if (!sid) return;
  await updateRotationConfig((cfg) => {
    if (on) cfg.blockedSeats[sid] = true;
    else delete cfg.blockedSeats[sid];
  });
}

export async function setChainBlocked(chainId, on) {
  await updateRotationConfig((cfg) => {
    if (cfg.chains[chainId]) cfg.chains[chainId].blocked = on === true;
  });
}

/* ---------------- 체인 글자(A, B, C…) · Seat 합치기(폴더 만들기) ---------------- */

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

/** 체인마다 글자 — 저장된 letter 가 있으면 그것, 없으면 만든 순서대로 남는 글자 */
export function chainLetters(chains = getRotationConfig().chains) {
  const entries = Object.entries(chains || {}).sort(
    (a, b) => Number(a[1]?.createdAt || a[1]?.updatedAt || 0) - Number(b[1]?.createdAt || b[1]?.updatedAt || 0)
  );
  const used = new Set(entries.map(([, c]) => String(c?.letter || "")).filter(Boolean));
  const out = {};
  let i = 0;
  for (const [id, c] of entries) {
    if (c?.letter) {
      out[id] = String(c.letter);
      continue;
    }
    while (i < LETTERS.length && used.has(LETTERS[i])) i += 1;
    out[id] = LETTERS[i] || `${i + 1}`;
    used.add(out[id]);
    i += 1;
  }
  return out;
}

export function nextFreeLetter(chains = {}) {
  const used = new Set(Object.values(chainLetters(chains)));
  for (const ch of LETTERS) if (!used.has(ch)) return ch;
  return `${used.size + 1}`;
}

/**
 * 아이폰 폴더처럼 Seat 를 다른 Seat 위에 놓아 합치기 — draggedSeatId 를 targetSeatId 의 체인 맨 뒤에 붙인다.
 * 대상이 체인에 없으면 [대상, 끌어온 Seat] 새 체인. 끌어온 Seat 가 다른 체인에 있었으면 거기서 빠진다.
 * 기능이 꺼져 있었으면 켠다(합치기 자체가 설정 행위). → { letter, seatIds, enabledNow } 또는 { error }
 */
export async function mergeSeatIntoChain(targetSeatId, draggedSeatId) {
  const target = String(targetSeatId || "").trim();
  const dragged = String(draggedSeatId || "").trim();
  if (!target || !dragged || target === dragged) return { error: "same" };
  const cfg = getRotationConfig();
  const chains = JSON.parse(JSON.stringify(cfg.chains || {}));
  const letters = chainLetters(chains);

  let targetChainId = Object.keys(chains).find((id) => (chains[id].seatIds || []).includes(target)) || "";
  if (targetChainId && (chains[targetChainId].seatIds || []).includes(dragged)) {
    // 같은 체인 안 — 순서 바꾸기: 끌던 Seat 를 대상 Seat 자리로 옮긴다(대상과 그 뒤는 한 칸씩 밀림)
    const ch = chains[targetChainId];
    const ids = (ch.seatIds || []).filter((x) => x !== dragged);
    const origIdx = (ch.seatIds || []).indexOf(dragged);
    let at = ids.indexOf(target);
    if (origIdx >= 0 && origIdx <= (ch.seatIds || []).indexOf(target)) at += 1; // 뒤로 옮길 땐 대상 뒤로
    ids.splice(at, 0, dragged);
    ch.seatIds = ids;
    if (!ch.letter) ch.letter = letters[targetChainId];
    ch.updatedAt = Date.now();
    const bs = { ...(cfg.blockedSeats || {}) };
    await saveRotationConfig({ enabled: cfg.enabled, chains, blockedSeats: bs });
    GL.rotationConfig = { enabled: cfg.enabled, chains, blockedSeats: bs };
    return { letter: ch.letter, seatIds: ch.seatIds, reordered: true };
  }

  // 끌어온 Seat 를 원래 체인에서 뺀다 (2개 미만이 되면 그 체인은 없앤다)
  for (const [id, ch] of Object.entries(chains)) {
    if (id === targetChainId) continue;
    if (!(ch.seatIds || []).includes(dragged)) continue;
    ch.seatIds = ch.seatIds.filter((x) => x !== dragged);
    if (ch.seatIds.length < 2) delete chains[id];
  }

  const now = Date.now();
  if (!targetChainId) {
    targetChainId = `c${now.toString(36)}`;
    const letter = nextFreeLetter(chains);
    chains[targetChainId] = { name: `체인 ${letter}`, letter, seatIds: [target, dragged], enabled: true, createdAt: now, updatedAt: now };
  } else {
    const ch = chains[targetChainId];
    if (!ch.letter) ch.letter = letters[targetChainId];
    ch.seatIds = [...(ch.seatIds || []), dragged];
    ch.updatedAt = now;
  }
  const enabledNow = cfg.enabled !== true;
  // 체인에 들어간 Seat 은 단독 블락에서 뺀다(체인 블락으로 관리)
  const bs = { ...(cfg.blockedSeats || {}) };
  delete bs[dragged];
  delete bs[target];
  await saveRotationConfig({ enabled: true, chains, blockedSeats: bs });
  GL.rotationConfig = { enabled: true, chains, blockedSeats: bs };
  const ch = chains[targetChainId];
  return { letter: ch.letter, seatIds: ch.seatIds, enabledNow };
}

/** 체인에서 Seat 하나 빼기 (2개 미만이 되면 체인 삭제) */
export async function removeSeatFromChain(chainId, seatId) {
  const cfg = getRotationConfig();
  const chains = JSON.parse(JSON.stringify(cfg.chains || {}));
  const ch = chains[chainId];
  if (!ch) return;
  ch.seatIds = (ch.seatIds || []).filter((x) => x !== seatId);
  if (ch.seatIds.length < 2) delete chains[chainId];
  const bs = { ...(cfg.blockedSeats || {}) };
  await saveRotationConfig({ enabled: cfg.enabled, chains, blockedSeats: bs });
  GL.rotationConfig = { enabled: cfg.enabled, chains, blockedSeats: bs };
}

/** 설정 일부만 바꿔 즉시 저장 (설정 창 자동 저장용) — mutate(cfgCopy) 가 고친 값을 저장 */
export async function updateRotationConfig(mutate) {
  const cfg = getRotationConfig();
  const next = {
    enabled: cfg.enabled === true,
    chains: JSON.parse(JSON.stringify(cfg.chains || {})),
    blockedSeats: { ...(cfg.blockedSeats || {}) }
  };
  mutate(next);
  for (const [id, ch] of Object.entries(next.chains)) {
    if (!Array.isArray(ch.seatIds) || ch.seatIds.length < 2) delete next.chains[id];
  }
  GL.rotationConfig = next;
  await saveRotationConfig(next);
  return next;
}

/** 새 체인 만들기 — 이미 다른 체인에 있던 Seat 는 거기서 빠진다 */
export async function createChain(seatIds, name = "") {
  const ids = [...new Set((seatIds || []).map((x) => String(x || "").trim()).filter(Boolean))];
  if (ids.length < 2) throw new Error("need_two");
  let made = null;
  await updateRotationConfig((cfg) => {
    for (const ch of Object.values(cfg.chains)) ch.seatIds = (ch.seatIds || []).filter((x) => !ids.includes(x));
    for (const x of ids) delete cfg.blockedSeats[x];
    const letter = nextFreeLetter(cfg.chains);
    const now = Date.now();
    const id = `c${now.toString(36)}`;
    made = { id, letter, name: String(name || "").trim().slice(0, 40) || `체인 ${letter}`, seatIds: ids, enabled: true, createdAt: now, updatedAt: now };
    cfg.chains[id] = { name: made.name, letter, seatIds: ids, enabled: true, createdAt: now, updatedAt: now };
    cfg.enabled = true;
  });
  return made;
}
