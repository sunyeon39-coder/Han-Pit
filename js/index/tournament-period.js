import { db } from "../firebase.js";
import {
  doc,
  getDoc,
  getDocFromServer,
  onSnapshot
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";

import { getTournamentId, resolveRelativePage } from "./core-utils.js";
import { isTournamentActive } from "./time-utils.js";
import { IX } from "./state.js";
import { escapeHtml } from "../shared/dom-utils.js";
import { readIndexEventsPersistedCache } from "./index-events-session-cache.js";
import { render } from "./event-cards-render.js";
import { renderIndexTopicBar } from "./topic-bar.js";
import { writeTopicCache } from "../shared/topic-cache.js";
import {
  isFirestoreQuotaCoolingDown,
  noteFirestoreQuotaExceeded
} from "../shared/firestore-quota-guard.js";

/* ===============================
   TOURNAMENT PERIOD GUARD
=============================== */
/* 대회 기간 밖 — 운영 관리자(시스템 admin·직접 허용)는 그대로 들어가고, 근무자만 허브로 */
let periodBypassCheck = () => false;
export function setPeriodBypassCheck(fn) {
  if (typeof fn === "function") periodBypassCheck = fn;
}
let bypassNoticeShown = false;
let periodChecking = false;
async function blockIfOutOfPeriod(message) {
  if (IX.periodBlocked || periodChecking) return;
  periodChecking = true;
  try {
    // 권한(프로필)을 아직 못 받았으면 잠깐 기다렸다가 판단 — 관리자가 튕기지 않게
    for (let i = 0; i < 40 && !periodBypassCheck() && !IX.currentUserProfile; i += 1) {
      await new Promise((r) => setTimeout(r, 250));
    }
    if (isTournamentActive(IX.currentTournament)) return;
    if (periodBypassCheck()) {
      if (!bypassNoticeShown) {
        bypassNoticeShown = true;
        import("../shared/toast.js")
          .then((m) => m.showToast?.("대회 기간이 아니에요 — 관리자라 들어왔어요", { durationMs: 3500 }))
          .catch(() => {});
      }
      return;
    }
    routeToHub(message);
  } finally {
    periodChecking = false;
  }
}
export { blockIfOutOfPeriod };

function routeToHub(message) {
  if (IX.periodBlocked) return;
  IX.periodBlocked = true;

  if (message) alert(message);
  location.replace(resolveRelativePage("hub.html"));
}

function showMissingTournamentOnIndex() {
  const urlTournamentId = new URLSearchParams(location.search).get("tournamentId");
  if (!String(urlTournamentId || "").trim()) {
    sessionStorage.removeItem("tournamentId");
  }
  if (IX.topbarTournamentName) {
    IX.topbarTournamentName.textContent = "Tournament Events";
  }

  const tid = getTournamentId();
  if (!IX.events.length && tid) {
    const cached = readIndexEventsPersistedCache(tid);
    if (cached?.length) {
      IX.events = cached;
      render();
      return;
    }
  }

  if (IX.events.length > 0) {
    console.warn("[index] tournament doc missing but events are loaded — keeping list");
    return;
  }
  const hubHref = resolveRelativePage("hub.html");
  if (IX.root) {
    IX.root.innerHTML = `
      <section class="index-boot-card" role="alert">
        <h2 class="index-boot-title">대회를 찾을 수 없습니다</h2>
        <a class="manage-btn index-boot-btn" href="${escapeHtml(hubHref)}">Han Pit 허브로 이동</a>
      </section>`;
  }
}

function applyTournamentDoc(docSnap) {
  if (!docSnap?.exists()) return false;

  const next = {
    id: docSnap.id,
    ...(docSnap.data() || {})
  };
  const prev = IX.currentTournament;
  const materiallyChanged =
    !prev ||
    prev.id !== next.id ||
    String(prev.requiredCode || "").trim() !== String(next.requiredCode || "").trim() ||
    String(prev.name || "") !== String(next.name || "") ||
    String(prev.endAt || "") !== String(next.endAt || "") ||
    String(prev.startAt || "") !== String(next.startAt || "");

  IX.currentTournament = next;
  writeTopicCache(next.id, next.topicText, next.topicI18n || null);
  renderIndexTopicBar();
  const code = String(next.requiredCode || "").trim();
  if (code && next.id) {
    sessionStorage.setItem(`tournamentRequiredCode:${next.id}`, code);
  }
  if (materiallyChanged) {
    window.dispatchEvent(new CustomEvent("hanpit-index-tournament-ready"));
  }

  const tournamentId = getTournamentId();
  if (IX.topbarTournamentName) {
    const name = IX.currentTournament.name || "Tournament Events";
    IX.topbarTournamentName.textContent = name;
    if (tournamentId) sessionStorage.setItem(`tournamentName:${tournamentId}`, name);
  }
  return true;
}

async function readTournamentDoc(ref) {
  let snap = await getDoc(ref);
  if (snap.exists() || snap.metadata?.hasPendingWrites) return snap;

  if (isFirestoreQuotaCoolingDown()) return snap;

  try {
    const serverSnap = await getDocFromServer(ref);
    if (serverSnap.exists()) return serverSnap;
  } catch (err) {
    noteFirestoreQuotaExceeded(err);
    console.warn("readTournamentDoc server:", err?.code || err);
  }
  return snap;
}

async function initTournamentPeriodWatch() {
  const tournamentId = getTournamentId();

  if (!tournamentId) {
    if (IX.topbarTournamentName) {
      IX.topbarTournamentName.textContent = "Tournament Events";
    }
    return;
  }

  sessionStorage.setItem("tournamentId", tournamentId);

  const cachedName = sessionStorage.getItem(`tournamentName:${tournamentId}`);
  if (cachedName && IX.topbarTournamentName) {
    IX.topbarTournamentName.textContent = cachedName;
  }

  const tournamentRef = doc(db, "tournaments", tournamentId);

  try {
    const snap = await readTournamentDoc(tournamentRef);

    if (!snap.exists()) {
      if (snap.metadata?.fromCache) {
        console.warn("[index] tournament cache miss — waiting for realtime/server");
      } else if (IX.indexBootComplete === true) {
        showMissingTournamentOnIndex();
        return;
      }
    } else {
      applyTournamentDoc(snap);

      if (!isTournamentActive(IX.currentTournament)) {
        void blockIfOutOfPeriod("대회 기간이 아니거나 종료되어 허브로 이동합니다.");
      }
    }

    if (IX.stopTournamentWatch) {
      IX.stopTournamentWatch();
      IX.stopTournamentWatch = null;
    }

    IX.stopTournamentWatch = onSnapshot(
      tournamentRef,
      (docSnap) => {
        if (!docSnap.exists()) {
          if (docSnap.metadata?.fromCache) return;
          if (IX.indexBootComplete !== true) return;
          showMissingTournamentOnIndex();
          return;
        }

        applyTournamentDoc(docSnap);

        if (!isTournamentActive(IX.currentTournament)) {
          void blockIfOutOfPeriod("대회 기간이 종료되어 허브로 이동합니다.");
        }
      },
      (error) => {
        console.error("❌ tournament watch error:", error);
      }
    );
  } catch (error) {
    console.error("❌ initTournamentPeriodWatch error:", error);
  }
}

export { routeToHub, initTournamentPeriodWatch };
