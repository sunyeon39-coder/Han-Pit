/**
 * 근무자 코드 — 대회 운영자(직접 허용 포함)가 index 에서 이 대회 근무자 코드를 넣고 뺀다.
 *  - 코드 = 이 대회 requiredCode (허브「대회 관리 · 공용 코드」). users/{uid}.accessCode 에 넣으면 그 사람이 이 대회 근무자.
 *  - 허브「접근 관리」(직접 허용·다른 대회·권한)는 시스템 admin 전용 그대로. 여기선 코드만.
 *  - 규칙: firestore.rules operatorCodeWriteOk — accessCodeTournamentId 로 어느 대회 운영자인지 확인
 */
import { auth, db } from "../firebase.js";
import { collection, doc, getDocs, updateDoc } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { escapeHtml } from "../shared/dom-utils.js";
import { getTournamentId } from "./core-utils.js";
import { IX } from "./state.js";
import { showToast } from "../shared/toast.js";

let modal = null;
let users = [];
let loading = false;
let filter = "all"; // all | mine
let query = "";
let busy = new Set();

function requiredCode() {
  const tid = getTournamentId();
  return String(
    IX.currentTournament?.requiredCode || (tid ? sessionStorage.getItem(`tournamentRequiredCode:${tid}`) : "") || ""
  ).trim();
}

function norm(v) {
  return String(v || "").trim().toLowerCase();
}

function ensureModal() {
  if (modal?.isConnected) return modal;
  modal = document.createElement("div");
  modal.className = "modal-backdrop worker-code-backdrop";
  modal.innerHTML = `
    <div class="modal-card worker-code-card" role="dialog" aria-label="근무자 코드">
      <div class="attendance-log-head">
        <h2>근무자 코드</h2>
        <button type="button" class="mini-btn" data-wc-close>닫기</button>
      </div>
      <p class="worker-code-hint" data-wc-hint></p>
      <div class="worker-code-tools">
        <input type="search" class="worker-code-search" data-wc-search placeholder="이름 또는 이메일 검색" autocomplete="off" />
        <div class="worker-code-tabs">
          <button type="button" class="worker-code-tab is-on" data-wc-filter="all">전체</button>
          <button type="button" class="worker-code-tab" data-wc-filter="mine">코드 있음</button>
        </div>
      </div>
      <div class="worker-code-list" data-wc-list></div>
    </div>`;
  document.body.appendChild(modal);
  modal.addEventListener("click", (e) => {
    if (e.target === modal || e.target.closest("[data-wc-close]")) {
      close();
      return;
    }
    const tab = e.target.closest("[data-wc-filter]");
    if (tab) {
      filter = tab.getAttribute("data-wc-filter") || "all";
      modal.querySelectorAll("[data-wc-filter]").forEach((b) => b.classList.toggle("is-on", b === tab));
      renderList();
      return;
    }
    const act = e.target.closest("[data-wc-act]");
    if (act) void toggleCode(act.getAttribute("data-wc-uid"), act.getAttribute("data-wc-act"));
  });
  modal.querySelector("[data-wc-search]").addEventListener("input", (e) => {
    query = e.target.value;
    renderList();
  });
  return modal;
}

function close() {
  modal?.classList.remove("show");
}

function statusOf(u, code) {
  const c = String(u.accessCode || "").trim();
  if (c && c === code) return "mine";
  if (c) return "other";
  return "none";
}

function renderList() {
  if (!modal) return;
  const code = requiredCode();
  const hint = modal.querySelector("[data-wc-hint]");
  const list = modal.querySelector("[data-wc-list]");
  if (!code) {
    hint.textContent = "";
    list.innerHTML = `<div class="worker-code-empty">이 대회에 공용 코드가 없어요. 허브 관리자에게 대회 코드 설정을 요청해 주세요.</div>`;
    return;
  }
  const mineCount = users.filter((u) => statusOf(u, code) === "mine").length;
  hint.textContent = `코드를 넣으면 그 사람이 이 대회 근무자로 들어올 수 있어요. 지금 ${mineCount}명`;
  if (loading) {
    list.innerHTML = `<div class="worker-code-empty">불러오는 중…</div>`;
    return;
  }
  const q = norm(query);
  const rows = users
    .filter((u) => (filter === "mine" ? statusOf(u, code) === "mine" : true))
    .filter((u) => !q || norm(u.nickname).includes(q) || norm(u.email).includes(q))
    .sort((a, b) => {
      const sa = statusOf(a, code) === "mine" ? 0 : 1;
      const sb = statusOf(b, code) === "mine" ? 0 : 1;
      return sa - sb || String(a.nickname || a.email).localeCompare(String(b.nickname || b.email), "ko");
    })
    .slice(0, 300);
  list.innerHTML = rows.length
    ? rows
        .map((u) => {
          const st = statusOf(u, code);
          const wait = busy.has(u.uid);
          const badge =
            st === "mine"
              ? `<span class="worker-code-badge is-mine">코드 있음</span>`
              : st === "other"
                ? `<span class="worker-code-badge is-other">다른 대회 코드</span>`
                : "";
          const btn =
            st === "mine"
              ? `<button type="button" class="mini-btn worker-code-btn is-remove" data-wc-act="remove" data-wc-uid="${escapeHtml(u.uid)}" ${wait ? "disabled" : ""}>빼기</button>`
              : `<button type="button" class="mini-btn worker-code-btn" data-wc-act="give" data-wc-uid="${escapeHtml(u.uid)}" ${wait ? "disabled" : ""}>넣기</button>`;
          return `<div class="worker-code-row">
              <div class="worker-code-who"><b data-i18n-skip>${escapeHtml(u.nickname || "-")}</b><small data-i18n-skip>${escapeHtml(u.email || "")}</small></div>
              ${badge}${btn}
            </div>`;
        })
        .join("")
    : `<div class="worker-code-empty">${filter === "mine" ? "코드가 있는 사람이 없어요" : "찾는 사람이 없어요"}</div>`;
}

async function loadUsers() {
  loading = true;
  renderList();
  try {
    const snap = await getDocs(collection(db, "users"));
    users = snap.docs.map((d) => {
      const x = d.data() || {};
      return {
        uid: d.id,
        nickname: String(x.nickname || x.displayName || "").trim(),
        email: String(x.email || "").trim(),
        accessCode: String(x.accessCode || "").trim()
      };
    });
  } catch (err) {
    console.warn("worker code users:", err?.code || err);
    users = [];
    showToast("사람 목록을 불러오지 못했어요.");
  } finally {
    loading = false;
    renderList();
  }
}

async function toggleCode(uid, act) {
  const code = requiredCode();
  const tid = getTournamentId();
  const u = users.find((x) => x.uid === uid);
  if (!u || !code || !tid || busy.has(uid)) return;
  const name = u.nickname || u.email || "이 사람";
  if (act === "give" && statusOf(u, code) === "other") {
    if (!window.confirm(`${name} 님은 다른 대회 코드가 있어요.\n이 대회 코드로 바꾸면 그 대회에는 못 들어가요. 바꿀까요?`)) return;
  }
  if (act === "remove" && !window.confirm(`${name} 님의 이 대회 근무자 코드를 뺄까요?`)) return;
  const next = act === "give" ? code : "";
  busy.add(uid);
  renderList();
  try {
    await updateDoc(doc(db, "users", uid), {
      accessCode: next,
      accessCodeTournamentId: tid,
      accessCodeUpdatedBy: String(auth.currentUser?.uid || ""),
      accessCodeUpdatedAt: Date.now()
    });
    u.accessCode = next;
    showToast(next ? `${name} 님에게 근무자 코드를 넣었어요` : `${name} 님의 근무자 코드를 뺐어요`);
    // 근무자 명단 다시 읽기
    IX.tournamentRosterLoadKey = "";
    import("./dealer-attendance-roster.js")
      .then((m) => m.loadTournamentDealerRosterOnce?.())
      .catch(() => {});
  } catch (err) {
    console.warn("worker code save:", err?.code || err);
    window.alert("저장하지 못했어요. 이 대회 운영 권한이 있는지 확인해 주세요.");
  } finally {
    busy.delete(uid);
    renderList();
  }
}

export function openWorkerCodeManager() {
  const m = ensureModal();
  query = "";
  filter = "all";
  m.querySelector("[data-wc-search]").value = "";
  m.querySelectorAll("[data-wc-filter]").forEach((b) => b.classList.toggle("is-on", b.getAttribute("data-wc-filter") === "all"));
  m.classList.add("show");
  void loadUsers();
}

let wired = false;
export function wireWorkerCodeButtonOnce() {
  if (wired) return;
  const btn = document.getElementById("workerCodeBtn");
  if (!btn) return;
  wired = true;
  btn.addEventListener("click", openWorkerCodeManager);
}
