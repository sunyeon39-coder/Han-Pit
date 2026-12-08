/**
 * 삭제된 카드 배치 이력 복원 — 카드를 지우면 Seat·배치 이력은 지워지지만 운영 로그(dealer_attendance_logs)의
 * 「배치됨(assigned/incoming)」 기록은 남는다. 그 기록으로 Seat 별 배치 이력을 다시 만든다.
 *  - 보관소(global_seats_archive)에 넣어 둔다 → 같은 날짜·카드ID·Box 로 카드를 다시 만들고 같은 번호 Seat 을
 *    만들면 이력이 이어진다(fs-seat-crud.js loadArchivedSeatHistory). 근무 요약에도 잡힌다.
 *  - 이미 다시 만든 Seat 이 있으면 그 Seat 이력에도 바로 합친다.
 *  - 앉은 시각 = 배치 기록 시각, 일어난 시각 = 그 사람의 다음 기록 또는 그 Seat 다음 배치 중 이른 것.
 */
import { db } from "../firebase.js";
import {
  collection,
  getDocs,
  query,
  updateDoc,
  where
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { escapeHtml } from "../shared/dom-utils.js";
import { getTournamentId } from "./core-utils.js";
import { IX } from "./state.js";
import { archiveSeatHistory, seatHistoryArchiveLabelKey } from "../shared/seat-history-archive.js";
import { showToast } from "../shared/toast.js";

const SEAT_HISTORY_MAX = 40;
let modal = null;
let groups = [];
let stats = { logs: 0, assigns: 0 };
let running = false;

function parseEventId(eid = "") {
  const p = String(eid || "").split("~");
  return p.length === 3 ? { date: p[0], cardId: p[1], boxId: p[2] } : { date: "", cardId: eid, boxId: "" };
}

function fmt(ms) {
  const n = Number(ms) || 0;
  if (!n) return "-";
  const d = new Date(n);
  const p = (x) => String(x).padStart(2, "0");
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 운영 로그 → { eventId, boxId, seats: Map(label → entries[]) } 목록 */
function buildGroups(logs, liveEventIds) {
  const byUid = new Map();
  for (const l of logs) {
    if (!l.uid) continue;
    if (!byUid.has(l.uid)) byUid.set(l.uid, []);
    byUid.get(l.uid).push(l);
  }
  byUid.forEach((list) => list.sort((a, b) => a.createdAt - b.createdAt));
  const seatAssigns = new Map(); // eid|bid|label → assigned logs (시간순)
  for (const l of logs) {
    if (l.action !== "assigned" && l.action !== "incoming") continue;
    if (!l.eventId) continue;
    const key = `${l.eventId}|${l.boxId}|${l.seatLabel}`;
    if (!seatAssigns.has(key)) seatAssigns.set(key, []);
    seatAssigns.get(key).push(l);
  }
  const out = new Map();
  seatAssigns.forEach((list, key) => {
    list.sort((a, b) => a.createdAt - b.createdAt);
    const [eventId, boxId, label] = key.split("|");
    const entries = [];
    list.forEach((l, i) => {
      const mine = byUid.get(l.uid) || [];
      const nextMine = mine.find((x) => x.createdAt > l.createdAt);
      const nextSeat = list.slice(i + 1).find((x) => x.uid !== l.uid && x.createdAt > l.createdAt);
      let leftAt = 0;
      let reason = "clear";
      if (nextSeat && (!nextMine || nextSeat.createdAt <= nextMine.createdAt)) {
        leftAt = nextSeat.createdAt;
        reason = "replace";
      } else if (nextMine) {
        leftAt = nextMine.createdAt;
        reason = nextMine.action === "checked_out" ? "checkout" : "clear";
      }
      // 같은 사람이 같은 Seat 에 다시 기록된 것(예약 → 배치)은 하나로
      const prev = entries[entries.length - 1];
      if (prev && prev.personUid === l.uid && (!prev.leftAt || prev.leftAt >= l.createdAt)) {
        if (leftAt) prev.leftAt = leftAt;
        prev.reason = reason;
        return;
      }
      entries.push({
        person: l.nickname || "-",
        personUid: l.uid,
        personEmail: "",
        seatedAt: l.createdAt,
        leftAt,
        reason
      });
    });
    if (!out.has(`${eventId}|${boxId}`)) {
      out.set(`${eventId}|${boxId}`, { eventId, boxId, seats: new Map(), last: 0, live: liveEventIds.has(eventId) });
    }
    const g = out.get(`${eventId}|${boxId}`);
    g.seats.set(label, entries);
    g.last = Math.max(g.last, ...entries.map((e) => e.leftAt || e.seatedAt));
  });
  // 삭제된 카드 먼저, 그다음 지금 있는 카드(같은 카드를 다시 만든 경우) — 각각 최근 순
  return [...out.values()].sort((a, b) => Number(a.live) - Number(b.live) || b.last - a.last);
}

async function loadLogs(tid) {
  const snap = await getDocs(query(collection(db, "dealer_attendance_logs"), where("tournamentId", "==", tid)));
  return snap.docs.map((d) => {
    const x = d.data() || {};
    return {
      uid: String(x.uid || "").trim(),
      nickname: String(x.nickname || "").trim(),
      action: String(x.action || "").trim(),
      eventId: String(x.eventId || "").trim(),
      boxId: String(x.boxId || "").trim(),
      seatLabel: String(x.seatLabel || "").trim(),
      createdAt: Number(x.createdAt) || 0
    };
  });
}

function ensureModal() {
  if (modal?.isConnected) return modal;
  modal = document.createElement("div");
  modal.className = "modal-backdrop worker-code-backdrop";
  modal.innerHTML = `
    <div class="modal-card worker-code-card" role="dialog" aria-label="삭제된 카드 이력 복원">
      <div class="attendance-log-head">
        <h2>삭제된 카드 이력 복원</h2>
        <button type="button" class="mini-btn" data-dh-close>닫기</button>
      </div>
      <p class="worker-code-hint">운영 로그에 남은 배치 기록으로 Seat 배치 이력을 다시 만들어요. 복원 후 같은 날짜·카드 ID·Box 로 카드와 같은 번호 Seat 을 만들면 이력이 이어져요.</p>
      <div class="worker-code-list" data-dh-list></div>
    </div>`;
  document.body.appendChild(modal);
  modal.addEventListener("click", (e) => {
    if (e.target === modal || e.target.closest("[data-dh-close]")) {
      modal.classList.remove("show");
      return;
    }
    const btn = e.target.closest("[data-dh-restore]");
    if (btn) void restoreGroup(Number(btn.getAttribute("data-dh-restore")));
    const more = e.target.closest("[data-dh-more]");
    if (more) more.closest(".dh-card")?.classList.toggle("is-open");
  });
  return modal;
}

function render(msg = "") {
  const list = modal?.querySelector("[data-dh-list]");
  if (!list) return;
  if (msg) {
    list.innerHTML = `<div class="worker-code-empty">${escapeHtml(msg)}</div>`;
    return;
  }
  if (!groups.length) {
    list.innerHTML = `<div class="worker-code-empty">운영 로그에 배치 기록이 없어요. (이 대회 운영 로그 ${stats.logs}건 · 배치 기록 ${stats.assigns}건)</div>`;
    return;
  }
  list.innerHTML = groups
    .map((g, i) => {
      const { date, cardId } = parseEventId(g.eventId);
      const labels = [...g.seats.keys()].sort((a, b) => a.localeCompare(b, "ko", { numeric: true }));
      const total = [...g.seats.values()].reduce((n, e) => n + e.length, 0);
      const detail = labels
        .map((lb) => {
          const rows = g.seats
            .get(lb)
            .map(
              (e) =>
                `<li><b data-i18n-skip>${escapeHtml(e.person)}</b> <span>${escapeHtml(fmt(e.seatedAt))} ~ ${escapeHtml(fmt(e.leftAt))}</span></li>`
            )
            .join("");
          return `<div class="dh-seat"><div class="dh-seat__h">SEAT ${escapeHtml(lb || "-")}</div><ul>${rows}</ul></div>`;
        })
        .join("");
      return `<div class="dh-card">
          <div class="worker-code-row">
            <div class="worker-code-who"><b data-i18n-skip>${escapeHtml(cardId)} · Box ${escapeHtml(g.boxId || "-")}</b> <span class="worker-code-badge ${g.live ? "is-mine" : ""}">${g.live ? "지금 있는 카드" : "삭제됨"}</span>
              <small>${escapeHtml(date)} · Seat ${labels.length}개 (${escapeHtml(labels.slice(0, 8).join(", "))}${labels.length > 8 ? " …" : ""}) · 기록 ${total}건</small></div>
            <button type="button" class="mini-btn" data-dh-more>보기</button>
            <button type="button" class="mini-btn worker-code-btn" data-dh-restore="${i}">복원</button>
          </div>
          <div class="dh-detail">${detail}</div>
        </div>`;
    })
    .join("");
}

async function restoreGroup(i) {
  const g = groups[i];
  const tid = getTournamentId();
  if (!g || !tid || running) return;
  const { cardId } = parseEventId(g.eventId);
  if (!window.confirm(`${cardId} · Box ${g.boxId} 카드의 Seat ${g.seats.size}개 배치 이력을 복원할까요?`)) return;
  running = true;
  render("복원 중…");
  let seatsMerged = 0;
  try {
    for (const [label, entries] of g.seats) {
      await archiveSeatHistory(tid, { eventId: g.eventId, boxId: g.boxId, label, seatHistory: entries });
    }
    // 이미 다시 만든 Seat 이 있으면 그 Seat 이력에도 합친다
    const snap = await getDocs(
      query(collection(db, "tournaments", tid, "global_seats"), where("currentEventId", "==", g.eventId))
    );
    for (const d of snap.docs) {
      const x = d.data() || {};
      if (String(x.boxId || "").trim() !== g.boxId) continue;
      const labelKey = seatHistoryArchiveLabelKey(String(x.label ?? x.no ?? "").trim());
      const match = [...g.seats.entries()].find(([lb]) => seatHistoryArchiveLabelKey(lb) === labelKey);
      if (!match) continue;
      const old = Array.isArray(x.seatHistory) ? x.seatHistory.filter((h) => h && typeof h === "object") : [];
      const key = (h) => `${h.personUid || h.person || ""}|${Number(h.seatedAt) || 0}`;
      const seen = new Set(old.map(key));
      const merged = [...old, ...match[1].filter((h) => !seen.has(key(h)))]
        .sort((a, b) => (Number(a.seatedAt) || 0) - (Number(b.seatedAt) || 0))
        .slice(-SEAT_HISTORY_MAX);
      await updateDoc(d.ref, { seatHistory: merged, updatedAt: Date.now() });
      seatsMerged += 1;
    }
    showToast(
      seatsMerged
        ? `복원했어요 — 지금 있는 Seat ${seatsMerged}개에도 이력을 넣었어요`
        : "복원했어요 — 같은 카드·번호로 Seat 을 만들면 이력이 보여요",
      { durationMs: 4500 }
    );
  } catch (err) {
    console.error("deleted card history restore:", err);
    window.alert("복원하지 못했어요. 잠시 후 다시 시도해 주세요.");
  } finally {
    running = false;
    render();
  }
}

export async function openDeletedCardHistoryRestore() {
  const tid = getTournamentId();
  if (!tid) return;
  const m = ensureModal();
  m.classList.add("show");
  render("운영 로그에서 찾는 중…");
  try {
    const logs = await loadLogs(tid);
    const live = new Set((IX.events || []).map((e) => String(e.id || "").trim()).filter(Boolean));
    stats = { logs: logs.length, assigns: logs.filter((l) => l.action === "assigned" || l.action === "incoming").length };
    groups = buildGroups(logs, live);
    render();
  } catch (err) {
    console.error("deleted card history load:", err);
    render("운영 로그를 불러오지 못했어요.");
  }
}

let wired = false;
export function wireDeletedCardHistoryRestoreOnce() {
  if (wired) return;
  const btn = document.getElementById("restoreDeletedCardHistoryBtn");
  if (!btn) return;
  wired = true;
  btn.addEventListener("click", () => void openDeletedCardHistoryRestore());
}
