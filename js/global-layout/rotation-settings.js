/**
 * 밀어내기 교대(로테이션 체인) 설정 창 — 관리자 전용, 바꾸면 바로 저장(저장 버튼 없음).
 *
 * - 체인 = Seat 순서. 마지막 다음이 ☕ 휴식(밀려난 딜러 → 대기).
 * - Seat 칩을 꾹 눌러(잠깐 누른 채) 끌면 순서 변경, ✕ 로 빼기.
 * - [+ 배치도에서 선택] → 창이 닫히고 배치도에서 Seat 를 순서대로 누른 뒤 Enter → 이름 입력 → Enter 로 저장.
 */
import { GL } from "./state.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import { escapeHtml } from "./utils.js";
import {
  chainLetters,
  createChain,
  getRotationConfig,
  nextFreeLetter,
  seatLabelText,
  setSeatBlocked,
  updateRotationConfig
} from "./rotation-chain.js";
import { toggleChainBlock } from "./chain-groups.js";
import { showToast } from "../shared/toast.js";
import { renderChainGroups, setChainGroupsAfterRender } from "./chain-groups.js";
import { isTestRevealMode, setTestRevealMode } from "./test-reveal-mode.js";

let root = null;

function seatById(sid) {
  return (GL.globalSeats || []).find((s) => String(s?.seatId || "").trim() === String(sid || "").trim()) || null;
}

function seatNo(sid) {
  const s = seatById(sid);
  return s ? seatLabelText(s).replace(/^SEAT\s*/i, "") : "?";
}

/* ---------------- 설정 창 ---------------- */

function close() {
  root?.remove();
  root = null;
  document.removeEventListener("keydown", onModalKey, true);
}

function onModalKey(e) {
  if (e.key === "Escape" && root) {
    e.stopPropagation();
    close();
  }
}

async function apply(mutate, okMsg = "") {
  try {
    await updateRotationConfig(mutate);
    if (okMsg) showToast(okMsg);
  } catch (err) {
    console.error("rotation config save:", err);
    showToast("저장에 실패했습니다.", { tone: "warn" });
  }
  render();
  renderChainGroups();
}

function render() {
  if (!root) return;
  const cfg = getRotationConfig();
  const letters = chainLetters(cfg.chains);
  const chains = Object.entries(cfg.chains || {});
  const rows = chains
    .map(([id, ch]) => {
      const ids = ch.seatIds || [];
      const chips = ids
        .map(
          (sid, i) => `<span class="gl-rc-chip ${i === 0 ? "is-head" : ""}" data-chip="${escapeHtml(id)}|${escapeHtml(sid)}">${i === 0 ? "▶" : ""}${escapeHtml(seatNo(sid))}<button type="button" class="gl-rc-chip-x" data-rc-rm="${escapeHtml(id)}|${escapeHtml(sid)}" aria-label="빼기">✕</button></span>`
        )
        .join('<i class="gl-rc-arrow">›</i>');
      const on = ch.enabled !== false;
      return `
        <li class="gl-rc-row ${on ? "" : "is-off"} ${ch.blocked === true ? "is-blocked" : ""}">
          <div class="gl-rc-row-head">
            <span class="gl-rc-letter">${escapeHtml(letters[id] || "?")}</span>
            <button type="button" class="gl-rc-name" data-rc-rename="${escapeHtml(id)}" title="이름 바꾸기">${escapeHtml(ch.name || "체인")}</button>
            <label class="gl-rc-switch" title="${on ? "켜짐" : "꺼짐"}"><input type="checkbox" data-rc-toggle="${escapeHtml(id)}" ${on ? "checked" : ""} /><span></span></label>
            <button type="button" class="gl-rc-block ${ch.blocked === true ? "is-on" : ""}" data-rc-block="${escapeHtml(id)}" title="${ch.blocked === true ? "블락 해제 — 다시 체인으로 사용" : "블락 — 지금 안 쓰는 테이블(교대 추천·밀어내기에서 뺌)"}">BLOCK</button>
            <button type="button" class="gl-rc-del" data-rc-del="${escapeHtml(id)}" aria-label="체인 삭제" title="체인 삭제">🗑</button>
          </div>
          <div class="gl-rc-chips" data-chips="${escapeHtml(id)}">${chips}<i class="gl-rc-arrow">›</i><span class="gl-rc-chip is-rest">☕</span></div>
        </li>`;
    })
    .join("");
  root.querySelector(".gl-insight-modal__body").innerHTML = `
    <p class="gl-rc-help">교대를 넣으면 한 칸씩 밀리고 ☕ 에서 휴식 · 칩을 꾹 눌러 끌면 순서 변경</p>
    ${chains.length ? `<ul class="gl-rc-list">${rows}</ul>` : `<p class="gl-insight-empty">아직 체인이 없습니다.</p>`}
    ${unchainedSeatsHtml(cfg)}
    <button type="button" class="gl-rc-pick-btn" id="rcPick">＋ 배치도에서 선택해 체인 만들기</button>
    <p class="gl-rc-tip">배치도에서 Seat 를 다른 Seat 위로 끌어 잠깐 두면 바로 합쳐집니다</p>
    <label class="gl-rc-test">
      <span>테스트: 배치확인 누르면 바로 "교대 5분 전" <small>(이 탭에서만)</small></span>
      <span class="gl-rc-switch"><input type="checkbox" id="rcTestReveal" ${isTestRevealMode() ? "checked" : ""} /><span></span></span>
    </label>`;
  const master = root.querySelector("#rcMaster");
  if (master) master.checked = cfg.enabled === true;
}

/** 체인에 안 들어간 Seat — 눌러서 BLOCK(지금 안 쓰는 테이블) */
function unchainedSeatsHtml(cfg) {
  const inChain = new Set(Object.values(cfg.chains || {}).flatMap((ch) => (ch?.seatIds || []).map(String)));
  const blocked = cfg.blockedSeats || {};
  const seats = (GL.globalSeats || [])
    .filter((s) => s?.seatId && !inChain.has(String(s.seatId)))
    .sort((a, b) => seatNo(a.seatId).localeCompare(seatNo(b.seatId), "ko", { numeric: true }));
  if (!seats.length) return "";
  const n = seats.filter((s) => blocked[String(s.seatId)] === true).length;
  const chips = seats
    .map((s) => {
      const sid = String(s.seatId);
      const on = blocked[sid] === true;
      return `<button type="button" class="gl-rc-solo ${on ? "is-blocked" : ""}" data-rc-seat-block="${escapeHtml(sid)}" aria-pressed="${on}" title="${on ? "블락 해제" : "블락 — 교대 추천에서 뺌"}">${escapeHtml(seatNo(sid))}</button>`;
    })
    .join("");
  return `
    <div class="gl-rc-solo-box">
      <div class="gl-rc-solo-head"><b>체인 없는 Seat</b><span>${seats.length}석${n ? ` · BLOCK ${n}` : ""} · 눌러서 BLOCK / 해제</span></div>
      <div class="gl-rc-solo-list">${chips}</div>
    </div>`;
}

/* 칩 꾹 눌러 끌기 — 마우스·터치 모두 (포인터 이벤트) */
const HOLD_MS = 180;
let chipDrag = null;

function chipFromPoint(x, y, chainId, except) {
  for (const el of document.elementsFromPoint(x, y)) {
    const chip = el.closest?.(".gl-rc-chip[data-chip]");
    if (chip && chip !== except && chip.getAttribute("data-chip").startsWith(`${chainId}|`)) return chip;
  }
  return null;
}

function clearChipMarks() {
  root?.querySelectorAll(".gl-rc-chip.drop-before, .gl-rc-chip.drop-after").forEach((c) => c.classList.remove("drop-before", "drop-after"));
}

function onChipDown(e) {
  const chip = e.target.closest?.(".gl-rc-chip[data-chip]");
  if (!chip || e.target.closest(".gl-rc-chip-x")) return;
  const [chainId, sid] = chip.getAttribute("data-chip").split("|");
  chipDrag = { chip, chainId, sid, x: e.clientX, y: e.clientY, active: false, pointerId: e.pointerId, target: null, after: false };
  chipDrag.timer = setTimeout(() => {
    if (!chipDrag) return;
    chipDrag.active = true;
    chip.classList.add("is-dragging");
    try {
      chip.setPointerCapture(e.pointerId);
      navigator.vibrate?.(10);
    } catch {
      /* noop */
    }
  }, HOLD_MS);
}

function onChipMove(e) {
  if (!chipDrag) return;
  const dx = e.clientX - chipDrag.x;
  const dy = e.clientY - chipDrag.y;
  if (!chipDrag.active) {
    if (Math.abs(dx) > 6 || Math.abs(dy) > 6) cancelChipDrag(); // 꾹 누르기 전에 움직이면 일반 스크롤/클릭
    return;
  }
  e.preventDefault();
  chipDrag.chip.style.transform = `translate(${dx}px, ${dy}px)`;
  clearChipMarks();
  const t = chipFromPoint(e.clientX, e.clientY, chipDrag.chainId, chipDrag.chip);
  chipDrag.target = t;
  if (t) {
    const r = t.getBoundingClientRect();
    chipDrag.after = e.clientX > r.left + r.width / 2;
    t.classList.add(chipDrag.after ? "drop-after" : "drop-before");
  }
}

function cancelChipDrag() {
  if (!chipDrag) return;
  clearTimeout(chipDrag.timer);
  chipDrag.chip.classList.remove("is-dragging");
  chipDrag.chip.style.transform = "";
  clearChipMarks();
  chipDrag = null;
}

function onChipUp() {
  if (!chipDrag) return;
  const d = chipDrag;
  cancelChipDrag();
  if (!d.active || !d.target) return;
  const targetSid = d.target.getAttribute("data-chip").split("|")[1];
  void apply((cfg) => {
    const ch = cfg.chains[d.chainId];
    if (!ch) return;
    const ids = ch.seatIds.filter((x) => x !== d.sid);
    let at = ids.indexOf(targetSid);
    if (at < 0) return;
    if (d.after) at += 1;
    ids.splice(at, 0, d.sid);
    ch.seatIds = ids;
    ch.updatedAt = Date.now();
  });
}

export function openRotationSettingsModal() {
  if (!canManageGlobalLayoutOps()) return;
  close();
  root = document.createElement("div");
  root.className = "gl-insight-modal gl-rc-modal";
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.innerHTML = `
    <div class="gl-insight-modal__backdrop" data-rc-close></div>
    <div class="gl-insight-modal__card">
      <div class="gl-insight-modal__head">
        <h2 class="gl-insight-modal__title">밀어내기 교대</h2>
        <label class="gl-rc-switch gl-rc-switch--lg" title="전체 켜기/끄기"><input type="checkbox" id="rcMaster" /><span></span></label>
        <button type="button" class="gl-insight-modal__x" data-rc-close aria-label="닫기">✕</button>
      </div>
      <div class="gl-insight-modal__body"></div>
    </div>`;
  root.addEventListener("click", (e) => {
    const el = e.target instanceof Element ? e.target : null;
    if (!el) return;
    if (el.closest("[data-rc-close]")) return close();
    if (el.closest("#rcPick")) {
      close();
      startChainPickMode();
      return;
    }
    const rm = el.closest("[data-rc-rm]");
    if (rm) {
      const [cid, sid] = String(rm.getAttribute("data-rc-rm")).split("|");
      void apply((cfg) => {
        const ch = cfg.chains[cid];
        if (ch) ch.seatIds = ch.seatIds.filter((x) => x !== sid);
      });
      return;
    }
    const sb = el.closest("[data-rc-seat-block]");
    if (sb) {
      const sid = String(sb.getAttribute("data-rc-seat-block"));
      const on = getRotationConfig().blockedSeats?.[sid] !== true;
      sb.classList.toggle("is-blocked", on);
      void setSeatBlocked(sid, on)
        .catch((err) => {
          console.error("seat block:", err);
          showToast("저장에 실패했습니다.", { tone: "warn" });
        })
        .then(() => {
          render();
          renderChainGroups();
        });
      return;
    }
    const blk = el.closest("[data-rc-block]");
    if (blk) {
      void toggleChainBlock(String(blk.getAttribute("data-rc-block"))).then(() => render());
      return;
    }
    const del = el.closest("[data-rc-del]");
    if (del) {
      const cid = String(del.getAttribute("data-rc-del"));
      const ch = getRotationConfig().chains?.[cid];
      if (!confirm(`"${ch?.name || "체인"}" 을(를) 삭제할까요?`)) return;
      void apply((cfg) => {
        delete cfg.chains[cid];
      }, "체인을 삭제했습니다.");
      return;
    }
    const rn = el.closest("[data-rc-rename]");
    if (rn) {
      const cid = String(rn.getAttribute("data-rc-rename"));
      const cur = getRotationConfig().chains?.[cid]?.name || "";
      const next = prompt("체인 이름", cur);
      if (next == null || !next.trim() || next.trim() === cur) return;
      void apply((cfg) => {
        if (cfg.chains[cid]) cfg.chains[cid].name = next.trim().slice(0, 40);
      });
    }
  });
  root.addEventListener("change", (e) => {
    const el = e.target instanceof Element ? e.target : null;
    if (!el) return;
    if (el.id === "rcTestReveal") {
      setTestRevealMode(el.checked);
      showToast(el.checked ? "테스트 모드 켜짐 — 배치확인 = 교대 5분 전" : "테스트 모드 꺼짐", { tone: el.checked ? "warn" : "ok" });
      return;
    }
    if (el.id === "rcMaster") {
      const on = el.checked;
      void apply((cfg) => {
        cfg.enabled = on;
      }, on ? "밀어내기 교대를 켰습니다." : "밀어내기 교대를 껐습니다.");
      return;
    }
    const tg = el.getAttribute?.("data-rc-toggle");
    if (tg) {
      const on = el.checked;
      void apply((cfg) => {
        if (cfg.chains[tg]) cfg.chains[tg].enabled = on;
      });
    }
  });
  root.addEventListener("pointerdown", onChipDown);
  root.addEventListener("pointermove", onChipMove);
  root.addEventListener("pointerup", onChipUp);
  root.addEventListener("pointercancel", cancelChipDrag);
  document.body.appendChild(root);
  document.addEventListener("keydown", onModalKey, true);
  render();
}

/* ---------------- 배치도에서 선택 모드 ---------------- */

let pick = null; // { ids: [], naming: false }
let bar = null;

function isPicking() {
  return Boolean(pick);
}

function renderPickBadges() {
  const inner = GL.app?.querySelector(".pc-canvas .canvas-inner");
  if (!inner) return;
  let layer = inner.querySelector(":scope > .gl-pick-layer");
  if (!pick) {
    layer?.remove();
    inner.querySelectorAll(".seat-box.is-chain-picked").forEach((b) => b.classList.remove("is-chain-picked"));
    return;
  }
  if (!layer) {
    layer = document.createElement("div");
    layer.className = "gl-pick-layer";
    inner.appendChild(layer);
  }
  const parts = [];
  inner.querySelectorAll(".seat-box[data-seat-id]").forEach((box) => {
    const sid = box.getAttribute("data-seat-id");
    const idx = pick.ids.indexOf(sid);
    box.classList.toggle("is-chain-picked", idx >= 0);
    if (idx < 0) return;
    const x = Number.parseFloat(box.style.left || "0") || 0;
    const y = Number.parseFloat(box.style.top || "0") || 0;
    parts.push(`<span class="gl-pick-num" style="left:${x + box.offsetWidth - 14}px;top:${y - 12}px">${idx === 0 ? "▶" : idx + 1}</span>`);
  });
  layer.innerHTML = parts.join("");
}

function renderBar() {
  if (!pick) {
    bar?.remove();
    bar = null;
    return;
  }
  if (!bar) {
    bar = document.createElement("div");
    bar.className = "gl-pick-bar";
    bar.addEventListener("click", (e) => {
      const el = e.target instanceof Element ? e.target : null;
      if (el?.closest("[data-pick-cancel]")) endPick(false);
      else if (el?.closest("[data-pick-done]")) advancePick();
    });
    document.body.appendChild(bar);
  }
  if (!pick.naming) {
    const n = pick.ids.length;
    bar.innerHTML = `
      <span class="gl-pick-bar__title">체인 만들기</span>
      <span class="gl-pick-bar__seq">${n ? pick.ids.map((sid, i) => `${i === 0 ? "▶" : ""}${escapeHtml(seatNo(sid))}`).join(" › ") + " › ☕" : "Seat 를 순서대로 누르세요"}</span>
      <button type="button" class="pill-inline primary" data-pick-done ${n >= 2 ? "" : "disabled"}>다음 (Enter)</button>
      <button type="button" class="pill-inline" data-pick-cancel>취소 (Esc)</button>`;
    return;
  }
  const letter = nextFreeLetter(getRotationConfig().chains);
  bar.innerHTML = `
    <span class="gl-pick-bar__title">체인 이름</span>
    <input type="text" class="gl-pick-bar__name" id="pickName" placeholder="체인 ${escapeHtml(letter)}" maxlength="40" autocomplete="off" enterkeyhint="done" />
    <button type="button" class="pill-inline primary" data-pick-done>저장 (Enter)</button>
    <button type="button" class="pill-inline" data-pick-cancel>취소 (Esc)</button>`;
  const input = bar.querySelector("#pickName");
  setTimeout(() => input?.focus(), 0);
}

function onPickKey(e) {
  if (!pick) return;
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    endPick(false);
  } else if (e.key === "Enter") {
    if (e.isComposing || e.keyCode === 229) return; // 한글 입력 조합 중 Enter 는 글자 확정용
    e.preventDefault();
    e.stopPropagation();
    advancePick();
  } else if (e.key === "Backspace" && !pick.naming) {
    // 마지막으로 누른 Seat 취소
    e.preventDefault();
    pick.ids.pop();
    renderBar();
    renderPickBadges();
  }
}

/** 선택 모드에서는 Seat 클릭이 원래 동작(배치·선택·끌기) 대신 체인 순서 고르기가 된다 */
function onPickPointerDown(e) {
  if (!pick || pick.naming) return;
  const box = e.target.closest?.(".pc-canvas .seat-box[data-seat-id]");
  if (!box) return;
  e.stopPropagation(); // Seat 끌어 옮기기 시작 막기
}

function onPickClick(e) {
  if (!pick || pick.naming) return;
  const box = e.target.closest?.(".pc-canvas .seat-box[data-seat-id]");
  if (!box) return;
  e.preventDefault();
  e.stopPropagation();
  const sid = box.getAttribute("data-seat-id");
  const i = pick.ids.indexOf(sid);
  if (i >= 0) pick.ids.splice(i, 1);
  else pick.ids.push(sid);
  renderBar();
  renderPickBadges();
}

async function advancePick() {
  if (!pick) return;
  if (!pick.naming) {
    if (pick.ids.length < 2) {
      showToast("Seat 를 2개 이상 순서대로 눌러 주세요.", { tone: "warn" });
      return;
    }
    pick.naming = true;
    renderBar();
    return;
  }
  const name = String(bar?.querySelector("#pickName")?.value || "").trim();
  const ids = [...pick.ids];
  try {
    const made = await createChain(ids, name);
    showToast(`체인 ${made.letter} "${made.name}" 저장: ${ids.map(seatNo).join(" › ")} › ☕`, { durationMs: 3500 });
    endPick(true);
  } catch (err) {
    console.error("createChain:", err);
    showToast("체인 저장에 실패했습니다.", { tone: "warn" });
  }
}

function endPick(reopen) {
  pick = null;
  setChainGroupsAfterRender(null);
  renderBar();
  renderPickBadges();
  document.body.classList.remove("gl-chain-picking");
  document.removeEventListener("keydown", onPickKey, true);
  GL.app?.removeEventListener("pointerdown", onPickPointerDown, true);
  GL.app?.removeEventListener("click", onPickClick, true);
  renderChainGroups();
  if (reopen) openRotationSettingsModal();
}

export function startChainPickMode() {
  if (!canManageGlobalLayoutOps()) return;
  if (!GL.app?.querySelector(".pc-canvas")) {
    showToast("PC 배치도 화면에서 사용할 수 있습니다.", { tone: "warn" });
    return;
  }
  if (pick) return;
  pick = { ids: [], naming: false };
  setChainGroupsAfterRender(renderPickBadges);
  document.body.classList.add("gl-chain-picking");
  // 패널이 배치도를 가리고 있으면 접어서 배치도가 보이게
  GL.mobileSheet?.classList.remove("open");
  document.addEventListener("keydown", onPickKey, true);
  GL.app?.addEventListener("pointerdown", onPickPointerDown, true);
  GL.app?.addEventListener("click", onPickClick, true);
  renderBar();
  renderPickBadges();
}

export function isChainPickMode() {
  return isPicking();
}
