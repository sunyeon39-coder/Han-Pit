/**
 * 「기록」 창 — 누가 · 언제 · 무엇을 바꿨는지 (관리자 전용, 읽기만).
 * 기록은 서버 트리거(functions/ops-audit.js)가 tournaments/{tid}/ops_audit 에 남긴다.
 * 최근 300건을 한 번 읽고(실시간 구독 아님 — 읽기 절약), 「새로고침」으로 다시 읽는다.
 * 검색: 이름 · Seat 번호 · 한 사람(운영자) 이름 · 동작(BLOCK, 교대 …) 아무거나.
 */
import { db } from "../firebase.js";
import {
  collection,
  getDocs,
  limit,
  orderBy,
  query
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { GL } from "./state.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";

const LOAD_LIMIT = 300;

let modalEl = null;
let rows = [];
let filterText = "";
let loading = false;
let loadError = "";

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

const DAY_FMT = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", month: "numeric", day: "numeric", weekday: "short" });
const TIME_FMT = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

function matches(r, q) {
  if (!q) return true;
  const hay = `${r.text} ${r.byName} ${(r.names || []).join(" ")}`.toLowerCase();
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w));
}

function listHtml() {
  if (loading && !rows.length) return `<div class="gl-audit-empty">불러오는 중…</div>`;
  if (loadError) return `<div class="gl-audit-empty">${escapeHtml(loadError)}</div>`;
  const shown = rows.filter((r) => matches(r, filterText));
  if (!shown.length) return `<div class="gl-audit-empty">${rows.length ? "검색 결과가 없습니다" : "아직 기록이 없습니다"}</div>`;
  let lastDay = "";
  const out = [];
  for (const r of shown) {
    const day = DAY_FMT.format(new Date(r.at));
    if (day !== lastDay) {
      lastDay = day;
      out.push(`<li class="gl-audit-day">${escapeHtml(day)}</li>`);
    }
    out.push(`
      <li class="gl-audit-row ${r.byServer ? "is-server" : ""}">
        <span class="gl-audit-row__time">${escapeHtml(TIME_FMT.format(new Date(r.at)))}</span>
        <span class="gl-audit-row__by">${escapeHtml(r.byName || "-")}</span>
        <span class="gl-audit-row__text">${escapeHtml(r.text)}</span>
      </li>`);
  }
  return `<ol class="gl-audit-list">${out.join("")}</ol>`;
}

function render() {
  if (!modalEl) return;
  const listWrap = modalEl.querySelector(".gl-audit-wrap");
  if (listWrap) listWrap.innerHTML = listHtml();
  const meta = modalEl.querySelector(".gl-audit-meta");
  if (meta) {
    const n = rows.filter((r) => matches(r, filterText)).length;
    meta.textContent = loading ? "불러오는 중…" : `${n}건${rows.length >= LOAD_LIMIT ? ` (최근 ${LOAD_LIMIT}건 중)` : ""} · 30일 보관`;
  }
}

async function load() {
  const tid = String(GL.tournamentId || "").trim();
  if (!tid || loading) return;
  loading = true;
  loadError = "";
  render();
  try {
    const snap = await getDocs(query(collection(db, "tournaments", tid, "ops_audit"), orderBy("at", "desc"), limit(LOAD_LIMIT)));
    rows = snap.docs.map((d) => ({ id: d.id, ...(d.data() || {}) }));
  } catch (err) {
    console.error("ops audit load:", err);
    loadError = String(err?.code || "").includes("permission") ? "이 대회 기록을 볼 권한이 없습니다" : "기록을 불러오지 못했습니다";
  } finally {
    loading = false;
    render();
  }
}

function close() {
  modalEl?.remove();
  modalEl = null;
  document.removeEventListener("keydown", onKeydown, true);
}

function onKeydown(e) {
  if (e.key === "Escape" && modalEl) {
    e.stopPropagation();
    close();
  }
}

export function openOpsAuditModal() {
  if (!canManageGlobalLayoutOps()) return;
  close();
  modalEl = document.createElement("div");
  modalEl.className = "gl-insight-modal gl-audit-modal";
  modalEl.setAttribute("role", "dialog");
  modalEl.setAttribute("aria-modal", "true");
  modalEl.innerHTML = `
    <div class="gl-insight-modal__backdrop" data-audit-close></div>
    <div class="gl-insight-modal__card">
      <div class="gl-insight-modal__head">
        <h2 class="gl-insight-modal__title">변경 기록</h2>
        <button type="button" class="gl-insight-modal__x" data-audit-close aria-label="닫기">✕</button>
      </div>
      <div class="gl-insight-modal__body">
        <div class="gl-audit-tools">
          <input type="search" class="gl-audit-search" placeholder="이름 · Seat 번호 · 운영자 · BLOCK · 교대 …" autocomplete="off" value="${escapeHtml(filterText)}" />
          <span class="gl-audit-meta"></span>
        </div>
        <div class="gl-audit-wrap"></div>
      </div>
      <div class="gl-insight-modal__foot">
        <button type="button" class="pill-inline" data-audit-reload>새로고침</button>
        <button type="button" class="pill-inline" data-audit-close>닫기</button>
      </div>
    </div>`;
  modalEl.addEventListener("click", (e) => {
    const el = e.target instanceof Element ? e.target : null;
    if (el?.closest("[data-audit-close]")) close();
    else if (el?.closest("[data-audit-reload]")) void load();
  });
  modalEl.addEventListener("input", (e) => {
    if (!(e.target instanceof HTMLInputElement) || !e.target.classList.contains("gl-audit-search")) return;
    filterText = e.target.value;
    render();
  });
  document.body.appendChild(modalEl);
  document.addEventListener("keydown", onKeydown, true);
  render();
  void load();
}
