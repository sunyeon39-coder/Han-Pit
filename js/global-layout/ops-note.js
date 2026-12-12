/**
 * 관리자 인수인계 메모 — 관리자끼리만 보는 짧은 메모 (예: "C석 딜러 18시 조퇴").
 * 공지(TOPIC)는 근무자 TV 에도 보이므로 따로 둔다.
 *
 * 저장: tournaments/{tid}/ops_private/handoff  {text, updatedAt, updatedByUid, updatedByName}
 *   (ops_private 는 rules 상 그 대회 운영자만 읽고 쓴다 — global_waiting_meta 는 근무자도 읽을 수 있어 안 씀)
 * 표시: PC 대기 패널 도구 줄 위 한 줄(panel-ui.js 가 opsNoteRowHtml() 을 넣는다). 누르면 고치기.
 * 다른 관리자가 고친 뒤 이 기기에서 아직 안 열어 봤으면 금색 테두리로 표시(기기별 localStorage).
 */
import { db } from "../firebase.js";
import { doc, onSnapshot, setDoc } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { GL } from "./state.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";

const MAX_LEN = 300;
const SEEN_KEY = "hanpit.opsNoteSeen";

let unsub = null;
let watchTid = "";
let note = { text: "", updatedAt: 0, updatedByUid: "", updatedByName: "" };
let editorEl = null;

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function myUid() {
  return String(GL.currentUser?.uid || "").trim();
}

function myName() {
  const p = GL.userProfile || {};
  return (
    String(p.nickname || p.displayName || p.name || "").trim() ||
    String(GL.currentUser?.displayName || "").trim() ||
    String(GL.currentUser?.email || "").split("@")[0] ||
    "운영자"
  );
}

function seenAt() {
  try {
    return Number(JSON.parse(localStorage.getItem(SEEN_KEY) || "{}")[GL.tournamentId] || 0) || 0;
  } catch {
    return 0;
  }
}

function markSeen() {
  try {
    const all = JSON.parse(localStorage.getItem(SEEN_KEY) || "{}");
    all[GL.tournamentId] = note.updatedAt || Date.now();
    localStorage.setItem(SEEN_KEY, JSON.stringify(all));
  } catch {
    /* 사생활 보호 모드 등 — 표시만 안 지워질 뿐 */
  }
}

function isUnseen() {
  return !!note.text && !!note.updatedAt && note.updatedByUid !== myUid() && note.updatedAt > seenAt();
}

const TIME_FMT = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", hour12: false });

function metaText() {
  if (!note.updatedAt) return "";
  const sameDay = new Date(note.updatedAt).toDateString() === new Date().toDateString();
  const when = sameDay
    ? TIME_FMT.format(new Date(note.updatedAt))
    : new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(note.updatedAt));
  return `${note.updatedByName || "운영자"} · ${when}`;
}

/** panel-ui.js 대기 패널 템플릿에 들어가는 한 줄 */
export function opsNoteRowHtml() {
  if (!canManageGlobalLayoutOps()) return "";
  const has = !!note.text;
  return `
    <button type="button" id="glOpsNote" class="gl-ops-note ${has ? "" : "is-empty"} ${isUnseen() ? "is-new" : ""}" title="관리자끼리만 보는 인수인계 메모 — 눌러서 고치기">
      <span class="gl-ops-note__label">메모</span>
      <span class="gl-ops-note__text">${has ? escapeHtml(note.text) : "인수인계 메모 없음 — 눌러서 작성"}</span>
      ${has ? `<span class="gl-ops-note__meta">${escapeHtml(metaText())}</span>` : ""}
    </button>`;
}

/** 패널 전체를 다시 그리지 않고 메모 줄만 바꾼다 */
function syncRow() {
  const el = document.getElementById("glOpsNote");
  if (!el) return;
  const tmp = document.createElement("div");
  tmp.innerHTML = opsNoteRowHtml().trim();
  const next = tmp.firstElementChild;
  if (next) el.replaceWith(next);
}

export function watchOpsNote() {
  const tid = String(GL.tournamentId || "").trim();
  if (!canManageGlobalLayoutOps() || !tid) {
    stopOpsNoteWatch();
    return;
  }
  if (unsub && watchTid === tid) return;
  stopOpsNoteWatch();
  watchTid = tid;
  unsub = onSnapshot(
    doc(db, "tournaments", tid, "ops_private", "handoff"),
    (snap) => {
      const d = snap.exists() ? snap.data() || {} : {};
      note = {
        text: String(d.text || ""),
        updatedAt: Number(d.updatedAt || 0) || 0,
        updatedByUid: String(d.updatedByUid || ""),
        updatedByName: String(d.updatedByName || "")
      };
      syncRow();
    },
    (err) => {
      console.warn("ops note watch:", err?.code || err);
      unsub = null;
      watchTid = "";
    }
  );
}

export function stopOpsNoteWatch() {
  if (unsub) unsub();
  unsub = null;
  watchTid = "";
}

function closeEditor() {
  editorEl?.remove();
  editorEl = null;
  document.removeEventListener("keydown", onEditorKeydown, true);
}

function onEditorKeydown(e) {
  if (!editorEl) return;
  if (e.key === "Escape") {
    e.stopPropagation();
    closeEditor();
  } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    void save();
  }
}

async function save(clear = false) {
  if (!editorEl) return;
  const ta = editorEl.querySelector("textarea");
  const text = clear ? "" : String(ta?.value || "").trim().slice(0, MAX_LEN);
  const btns = editorEl.querySelectorAll("button");
  btns.forEach((b) => (b.disabled = true));
  try {
    await setDoc(doc(db, "tournaments", GL.tournamentId, "ops_private", "handoff"), {
      text,
      updatedAt: Date.now(),
      updatedByUid: myUid(),
      updatedByName: myName()
    });
    closeEditor();
  } catch (err) {
    console.error("ops note save:", err);
    btns.forEach((b) => (b.disabled = false));
    alert("메모 저장에 실패했습니다.");
  }
}

export function openOpsNoteEditor() {
  if (!canManageGlobalLayoutOps() || !GL.tournamentId) return;
  markSeen();
  syncRow();
  closeEditor();
  editorEl = document.createElement("div");
  editorEl.className = "gl-insight-modal gl-ops-note-modal";
  editorEl.setAttribute("role", "dialog");
  editorEl.setAttribute("aria-modal", "true");
  editorEl.innerHTML = `
    <div class="gl-insight-modal__backdrop" data-note-close></div>
    <div class="gl-insight-modal__card">
      <div class="gl-insight-modal__head">
        <h2 class="gl-insight-modal__title">인수인계 메모</h2>
        <button type="button" class="gl-insight-modal__x" data-note-close aria-label="닫기">✕</button>
      </div>
      <div class="gl-insight-modal__body">
        <p class="gl-ops-note-modal__hint">관리자끼리만 보입니다 (근무자 화면·TV 에는 안 나옴). ${note.updatedAt ? `마지막 수정: ${escapeHtml(metaText())}` : ""}</p>
        <textarea maxlength="${MAX_LEN}" rows="4" placeholder="예: C석 딜러 18시 조퇴 / 7번 테이블 칩 정리 필요">${escapeHtml(note.text)}</textarea>
      </div>
      <div class="gl-insight-modal__foot">
        ${note.text ? `<button type="button" class="pill-inline" data-note-clear>지우기</button>` : ""}
        <button type="button" class="pill-inline" data-note-close>취소</button>
        <button type="button" class="pill-inline is-primary" data-note-save>저장</button>
      </div>
    </div>`;
  editorEl.addEventListener("click", (e) => {
    const el = e.target instanceof Element ? e.target : null;
    if (el?.closest("[data-note-close]")) closeEditor();
    else if (el?.closest("[data-note-save]")) void save();
    else if (el?.closest("[data-note-clear]")) {
      if (confirm("메모를 지울까요?")) void save(true);
    }
  });
  document.body.appendChild(editorEl);
  document.addEventListener("keydown", onEditorKeydown, true);
  const ta = editorEl.querySelector("textarea");
  ta?.focus();
  ta?.setSelectionRange(ta.value.length, ta.value.length);
}
