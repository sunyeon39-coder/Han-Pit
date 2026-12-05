/**
 * 밀어내기 교대(로테이션 체인) 설정 창 — 관리자 전용.
 * 체인 = Seat 순서. 마지막 Seat 다음이 "휴식(브레이크)" — 거기서 밀려난 딜러는 대기로 간다.
 */
import { GL } from "./state.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import { escapeHtml, getGlobalSeatRowKey, seatCanvasDigitsOnly } from "./utils.js";
import { getRotationConfig, saveRotationConfig, seatLabelText } from "./rotation-chain.js";
import { showToast } from "../shared/toast.js";

let root = null;
let draft = null;

function seatById(sid) {
  return (GL.globalSeats || []).find((s) => String(s?.seatId || "").trim() === String(sid || "").trim()) || null;
}

function chainText(seatIds = []) {
  const parts = seatIds.map((sid) => {
    const s = seatById(sid);
    return s ? seatLabelText(s) : "(삭제된 Seat)";
  });
  return `${parts.join(" → ")} → 휴식`;
}

function close() {
  root?.remove();
  root = null;
  draft = null;
  document.removeEventListener("keydown", onKey, true);
}

function onKey(e) {
  if (e.key === "Escape" && root) {
    e.stopPropagation();
    close();
  }
}

function selectedSeatIdsInOrder() {
  const out = [];
  for (const key of GL.selectedSeatIds || []) {
    const s = (GL.globalSeats || []).find((x) => getGlobalSeatRowKey(x) === key || String(x?.seatId || "") === key);
    if (s?.seatId && !out.includes(String(s.seatId))) out.push(String(s.seatId));
  }
  return out;
}

/** "1 2 3" / "1,2,3" → seatId 목록. 같은 번호가 여러 Seat 에 있으면 오류 */
function resolveLabels(text) {
  const tokens = String(text || "")
    .split(/[\s,>→-]+/)
    .map((t) => t.replace(/^seat/i, "").trim())
    .filter(Boolean);
  const ids = [];
  for (const t of tokens) {
    const matches = (GL.globalSeats || []).filter(
      (s) => String(seatCanvasDigitsOnly(s?.label, s?.no)).trim().toLowerCase() === t.toLowerCase()
    );
    if (!matches.length) return { error: `SEAT ${t} 을(를) 찾을 수 없습니다.` };
    if (matches.length > 1) {
      return { error: `SEAT ${t} 이(가) ${matches.length}개 있습니다. 배치도에서 Seat 를 순서대로 선택한 뒤 "선택한 Seat 로 추가"를 눌러 주세요.` };
    }
    ids.push(String(matches[0].seatId));
  }
  return { ids };
}

function validateNewChain(ids, exceptChainId = "") {
  if (ids.length < 2) return "Seat 를 2개 이상 넣어 주세요.";
  if (new Set(ids).size !== ids.length) return "같은 Seat 가 두 번 들어 있습니다.";
  for (const [cid, ch] of Object.entries(draft.chains)) {
    if (cid === exceptChainId) continue;
    const dup = ids.find((sid) => (ch.seatIds || []).includes(sid));
    if (dup) {
      const s = seatById(dup);
      return `${s ? seatLabelText(s) : dup} 은(는) 이미 "${ch.name || "체인"}" 에 들어 있습니다.`;
    }
  }
  return "";
}

function render() {
  if (!root || !draft) return;
  const chains = Object.entries(draft.chains);
  const selCount = selectedSeatIdsInOrder().length;
  const rows = chains.length
    ? chains
        .map(
          ([id, ch]) => `
        <li class="gl-rot-cfg-row">
          <label class="gl-rot-cfg-check"><input type="checkbox" data-rc-toggle="${escapeHtml(id)}" ${ch.enabled === false ? "" : "checked"} /></label>
          <div class="gl-rot-cfg-main">
            <b>${escapeHtml(ch.name || "체인")}</b>
            <span>${escapeHtml(chainText(ch.seatIds || []))}</span>
          </div>
          <button type="button" class="pill-inline danger" data-rc-del="${escapeHtml(id)}">삭제</button>
        </li>`
        )
        .join("")
    : `<li class="gl-insight-empty">아직 체인이 없습니다.</li>`;
  root.querySelector(".gl-insight-modal__body").innerHTML = `
    <label class="gl-rot-cfg-master">
      <input type="checkbox" id="rcEnabled" ${draft.enabled ? "checked" : ""} />
      <span><b>밀어내기 교대 사용</b><small>끄면 모든 Seat 가 일반 교대(기존 딜러 → 대기)로 동작합니다.</small></span>
    </label>
    <p class="gl-insight-hint">체인의 Seat 에 교대를 넣으면 그 Seat 딜러가 다음 Seat 로, 그 딜러가 또 다음으로 밀리고, 마지막 Seat(브레이크 앞)에서 밀려난 딜러만 대기(휴식)로 갑니다. 중간에 빈 Seat 가 있으면 거기서 멈춥니다. 이동은 일반 교대와 같이 배치확인 10분 뒤(즉시확인은 1분 안) 한꺼번에 이뤄지고, 이동하는 딜러에게도 5분에 알림이 갑니다.</p>
    <ul class="gl-rot-cfg-list">${rows}</ul>
    <div class="gl-rot-cfg-add">
      <div class="gl-rot-cfg-add-row">
        <input id="rcName" type="text" placeholder="체인 이름 (예: A테이블 줄)" autocomplete="off" />
      </div>
      <div class="gl-rot-cfg-add-row">
        <input id="rcSeats" type="text" placeholder="Seat 순서 (예: 1 2 3) — 마지막 다음이 휴식" autocomplete="off" />
        <button type="button" class="pill-inline" id="rcAddByLabel">번호로 추가</button>
      </div>
      <button type="button" class="pill-inline" id="rcAddBySelection" ${selCount >= 2 ? "" : "disabled"}>배치도에서 선택한 Seat 로 추가 (클릭한 순서, ${selCount}개)</button>
      <p class="gl-rot-cfg-err" id="rcErr"></p>
    </div>`;
}

function setErr(msg) {
  const el = root?.querySelector("#rcErr");
  if (el) el.textContent = msg || "";
}

function addChain(ids) {
  const err = validateNewChain(ids);
  if (err) {
    setErr(err);
    return;
  }
  const name = String(root.querySelector("#rcName")?.value || "").trim() || `체인 ${Object.keys(draft.chains).length + 1}`;
  const id = `c${Date.now().toString(36)}`;
  draft.chains[id] = { name: name.slice(0, 40), seatIds: ids, enabled: true, updatedAt: Date.now() };
  if (!draft.enabled) draft.enabled = true;
  render();
}

async function save() {
  const btn = root?.querySelector("#rcSave");
  if (btn) btn.disabled = true;
  try {
    await saveRotationConfig(draft);
    showToast(draft.enabled ? "밀어내기 교대 설정을 저장했습니다." : "밀어내기 교대를 껐습니다.");
    close();
  } catch (err) {
    console.error("saveRotationConfig:", err);
    setErr("저장에 실패했습니다. 잠시 후 다시 시도해 주세요.");
    if (btn) btn.disabled = false;
  }
}

export function openRotationSettingsModal() {
  if (!canManageGlobalLayoutOps()) return;
  close();
  const cfg = getRotationConfig();
  draft = {
    enabled: cfg.enabled === true,
    chains: JSON.parse(JSON.stringify(cfg.chains || {}))
  };
  root = document.createElement("div");
  root.className = "gl-insight-modal";
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.innerHTML = `
    <div class="gl-insight-modal__backdrop" data-rc-close></div>
    <div class="gl-insight-modal__card">
      <div class="gl-insight-modal__head">
        <h2 class="gl-insight-modal__title">밀어내기 교대 (로테이션)</h2>
        <button type="button" class="gl-insight-modal__x" data-rc-close aria-label="닫기">✕</button>
      </div>
      <div class="gl-insight-modal__body"></div>
      <div class="gl-insight-modal__foot">
        <button type="button" class="pill-inline" data-rc-close>닫기</button>
        <button type="button" class="pill-inline primary" id="rcSave">저장</button>
      </div>
    </div>`;
  root.addEventListener("click", (e) => {
    const el = e.target instanceof Element ? e.target : null;
    if (!el) return;
    if (el.closest("[data-rc-close]")) return close();
    if (el.closest("#rcSave")) return void save();
    const del = el.closest("[data-rc-del]");
    if (del) {
      delete draft.chains[String(del.getAttribute("data-rc-del"))];
      return render();
    }
    if (el.closest("#rcAddByLabel")) {
      const r = resolveLabels(root.querySelector("#rcSeats")?.value);
      if (r.error) return setErr(r.error);
      return addChain(r.ids);
    }
    if (el.closest("#rcAddBySelection")) return addChain(selectedSeatIdsInOrder());
  });
  root.addEventListener("change", (e) => {
    const el = e.target instanceof Element ? e.target : null;
    if (!el) return;
    if (el.id === "rcEnabled") draft.enabled = el.checked;
    const tg = el.getAttribute?.("data-rc-toggle");
    if (tg && draft.chains[tg]) draft.chains[tg].enabled = el.checked;
  });
  document.body.appendChild(root);
  document.addEventListener("keydown", onKey, true);
  render();
}
