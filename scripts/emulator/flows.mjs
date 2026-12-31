#!/usr/bin/env node
/**
 * 로컬 테스트 환경 동작 점검 — 관리자로 통합 배치도를 열고 실제 버튼을 눌러
 * 통합 배치도: 배정 → 실행취소 → 다시실행 → 비우기 → BLOCK → 대기 추가·삭제 → 교대 추천·근무 요약(엑셀) 창 → 좌석 추가·삭제 → 밀어내기 → 대기 자동 복구·정리 → Seat 번호·카드 바꾸기 → TV 모드 → 배치확인(예약)·교대 취소 → 끌어다 놓기 → 호출 → 근무 전→근무 시작 → 비상/Break → Seat 기록 복원 → 메모·TOPIC
 * index: 딜러 출근·근무 합계·퇴근, 관리자 근무 합계·인건비 저장·전체 배치도 편집·인건비 페이지 / hub: 딜러 닉네임 → 대기 명단 반영, 시스템 관리자 코드·허용 주고 빼기
 * 결과가 에뮬레이터 DB 에 맞게 저장됐는지 확인한다.
 * (에뮬레이터 + emu:serve 가 켜져 있어야 함, 시작 전에 샘플 데이터를 다시 넣는다)
 *
 * 사용: node scripts/emulator/flows.mjs
 */
import { createServer } from "node:net";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
execFileSync(process.execPath, [join(here, "seed.mjs")], { stdio: "ignore" });

const BASE = "http://localhost:5050";
const TID = "test-tournament";
const FS = "http://127.0.0.1:8080/v1/projects/demo-hanpit/databases/(default)/documents";
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
// 빈 포트를 받아 쓴다 (예전 크롬이 남아 있어도 엉뚱한 크롬에 붙지 않게)
const PORT = await new Promise((resolve) => {
  const srv = createServer();
  srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- DB 읽기 (에뮬레이터 관리자 권한) ----------
function plain(v) {
  if (!v) return null;
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("nullValue" in v) return null;
  if ("timestampValue" in v) return v.timestampValue;
  if ("mapValue" in v) return Object.fromEntries(Object.entries(v.mapValue.fields || {}).map(([k, x]) => [k, plain(x)]));
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(plain);
  return null;
}
async function list(col) {
  const r = await fetch(`${FS}/tournaments/${TID}/${col}?pageSize=300`, { headers: { Authorization: "Bearer owner" } });
  const j = await r.json();
  return (j.documents || []).map((d) => ({ _id: d.name.split("/").pop(), ...Object.fromEntries(Object.entries(d.fields || {}).map(([k, v]) => [k, plain(v)])) }));
}
async function getDoc(path) {
  const r = await fetch(`${FS}/${path}`, { headers: { Authorization: "Bearer owner" } });
  if (r.status === 404) return null;
  const d = await r.json();
  return Object.fromEntries(Object.entries(d.fields || {}).map(([k, v]) => [k, plain(v)]));
}
const seatBy = async (seatId) => (await list("global_seats")).find((s) => s.seatId === seatId) || null;
const waitingNames = async () => (await list("global_waiting")).map((w) => w.name);
const waitingBy = async (name) => (await list("global_waiting")).find((w) => w.name === name) || null;
const isEmpty = (p) => !p || p === "비어있음";

// ---------- 브라우저 ----------
const chrome = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "hanpit-flows-"))}`, "about:blank"], { stdio: "ignore" });
// 중간에 실패해 끝나도 띄운 크롬은 반드시 닫는다
process.on("exit", () => { try { chrome.kill(); } catch {} });
// 어디서 멈추더라도 4분 뒤엔 실패로 끝낸다
setTimeout(() => { console.log("✗ 전체 시간 초과(4분) — 어딘가에서 멈춤"); process.exit(1); }, 240000).unref();
process.on("uncaughtException", (err) => { console.error(err); process.exit(1); });
process.on("unhandledRejection", (err) => { console.error(err); process.exit(1); });
console.log("· 크롬 시작");
let chromeUp = false;
for (let i = 0; i < 120; i++) {
  try { await fetch(`http://127.0.0.1:${PORT}/json/version`); chromeUp = true; break; } catch { await sleep(250); }
}
if (!chromeUp) throw new Error("크롬이 30초 안에 뜨지 않음");
const target = await (await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: "PUT" })).json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0;
const pending = new Map();
const errors = [];
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); }
  // FLOWS_LOG=1 이면 브라우저 콘솔을 그대로 보여 준다 (실패 원인 찾을 때)
  if (process.env.FLOWS_LOG && m.method === "Runtime.consoleAPICalled") console.log("    [console." + m.params.type + "]", m.params.args.map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 300));
  if (m.method === "Runtime.exceptionThrown") errors.push("예외: " + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text).split("\n")[0]);
  // 알림창(alert)은 실패를 알리는 문구일 때만 오류로 센다 ("~되었습니다" 같은 성공 안내는 제외)
  const alertText = String(m.params?.args?.[0]?.value || "") === "ALERT" ? String(m.params.args[1]?.value || "") : "";
  if (m.method === "Runtime.consoleAPICalled" && (m.params.type === "error" || /실패|권한|없습니다|오류|못|문제/.test(alertText))) {
    errors.push(m.params.type + ": " + m.params.args.map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 200));
  }
};
// 크롬 명령마다 20초 제한 — 응답이 안 오면 멈추지 말고 어디서 막혔는지 알린다
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const myId = ++id;
  const timer = setTimeout(() => { pending.delete(myId); reject(new Error(`크롬 응답 없음(20초): ${method}`)); }, 20000);
  pending.set(myId, (v) => { clearTimeout(timer); resolve(v); });
  ws.send(JSON.stringify({ id: myId, method, params }));
});
const evaluate = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }))?.result?.value;
await send("Runtime.enable");
await send("Page.enable");
await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
// 확인창은 모두 "예", 알림창은 기록만
await send("Page.addScriptToEvaluateOnNewDocument", { source: `window.confirm=()=>true;window.alert=(m)=>console.log("ALERT",String(m));` });

async function waitFor(label, fn, ms = 12000) {
  const t0 = Date.now();
  for (;;) {
    let ok = false;
    try { ok = await fn(); } catch { ok = false; }
    if (ok) return true;
    if (Date.now() - t0 > ms) throw new Error("시간 초과: " + label);
    await sleep(300);
  }
}
async function click(selector) {
  const ok = await evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)return false;el.click();return true;})()`);
  if (!ok) throw new Error("못 찾음: " + selector);
}
// 앱은 이전 처리가 끝나기 전 클릭을 일부러 무시한다(두 번 기록 방지) — 결과가 DB 에 보일 때까지 3초마다 다시 누른다
async function clickUntil(label, selector, done, ms = 20000) {
  const t0 = Date.now();
  for (;;) {
    if (await has(selector)) await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
    const until = Date.now() + 3000;
    while (Date.now() < until) {
      if (await done().catch(() => false)) return;
      await sleep(300);
    }
    if (Date.now() - t0 > ms) throw new Error("시간 초과: " + label);
  }
}
const has = (selector) => evaluate(`!!document.querySelector(${JSON.stringify(selector)})`);
const widOf = (name) => evaluate(`(()=>{for(const el of document.querySelectorAll("[data-wid]")){if(el.textContent.includes(${JSON.stringify(name)}))return el.getAttribute("data-wid")}return ""})()`);

// 다른 계정으로 바꿔 로그인 — 이 사이트의 저장값(로그인 정보 포함)을 지우고 테스트 로그인
async function loginAs(email) {
  console.log("· 로그인: " + (email.endsWith("@hanpit.test") ? email : "시스템 관리자"));
  // 빈 페이지로 먼저 — 열려 있던 앱 화면이 저장값이 지워진 걸(로그아웃) 보고 스스로 login.html 로
  // 옮겨 가면(emu=1 없이) 아래 이동과 겹쳐 테스트 로그인이 안 되는 경우가 있었다 (2026-12-31)
  await send("Page.navigate", { url: "about:blank" });
  await sleep(300);
  await send("Storage.clearDataForOrigin", { origin: BASE, storageTypes: "all" });
  await send("Page.navigate", { url: `${BASE}/login.html?emu=1&emuLogin=${encodeURIComponent(email)}` });
  await waitFor("로그인 후 허브로 이동", () => evaluate("location.pathname==='/hub.html'"), 20000).catch(async (e) => {
    throw new Error(e.message + " (지금 " + (await evaluate("location.href+' · '+document.body.innerText.slice(0,120).replace(/\\s+/g,' ')")) + ")");
  });
  await sleep(1000);
}
const isShown = (selector) => evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});return !!el&&el.classList.contains("show")})()`);

let passed = 0;
const results = [];
async function step(name, fn) {
  const before = errors.length;
  try {
    await fn();
    if (errors.length > before) throw new Error(errors.slice(before).join(" / "));
    passed++;
    results.push(`  ✓ ${name}`);
  } catch (err) {
    results.push(`  ✗ ${name} — ${err.message}`);
  }
  console.log(results[results.length - 1]);
}

// ---------- 시나리오: 통합 배치도 (관리자) ----------
await loginAs("admin@hanpit.test");
await send("Page.navigate", { url: `${BASE}/global-layout.html?tournamentId=${TID}` });
await waitFor("대기 목록 표시", () => has("[data-wid]"), 20000).catch(async (e) => {
  throw new Error(e.message + " (지금 " + (await evaluate("location.href+' · '+document.body.innerText.slice(0,200).replace(/\\s+/g,' ')")) + ")");
});
await sleep(1500);

const A = "딜러07";
await step("대기자 → 빈 Seat 7 배정 (즉시확인)", async () => {
  const wid = await widOf(A);
  if (!wid) throw new Error("대기 줄 없음");
  await click(`[data-wid="${wid}"]`);
  await sleep(300);
  await click(`[data-assign-seat="seat_t07"]`);
  await sleep(300);
  await click("#waitConfirmAssignNowBtn");
  await waitFor("DB 반영", async () => (await seatBy("seat_t07"))?.person === A && !(await waitingNames()).includes(A));
});
await step("실행취소 → Seat 7 비고 대기로 복귀", async () => {
  await clickUntil("DB 반영", "#globalUndoToolbarBtn:not([disabled])", async () => isEmpty((await seatBy("seat_t07"))?.person) && (await waitingNames()).includes(A));
});
await step("다시실행 → 다시 Seat 7", async () => {
  await clickUntil("DB 반영", "#globalRedoToolbarBtn:not([disabled])", async () => (await seatBy("seat_t07"))?.person === A && !(await waitingNames()).includes(A));
});
await step("Seat 7 비우기 → 대기로", async () => {
  await sleep(800);
  await waitFor("비우기 버튼", () => has(`[data-clear-seat="seat_t07"]`));
  await click(`[data-clear-seat="seat_t07"]`);
  await waitFor("DB 반영", async () => isEmpty((await seatBy("seat_t07"))?.person) && (await waitingNames()).includes(A));
});
await step("BLOCK 켜기·끄기", async () => {
  const wid = await widOf("딜러08");
  // 저장하는 동안 체크칸이 잠기고 목록이 다시 그려지므로, 다시 누를 수 있을 때까지 기다린다
  const ready = () => evaluate(`(()=>{const el=document.querySelector('input[data-block-wid="${wid}"]');return !!el&&!el.disabled})()`);
  await waitFor("체크칸", ready);
  await click(`input[data-block-wid="${wid}"]`);
  await waitFor("BLOCK 켜짐", async () => (await waitingBy("딜러08"))?.blockChecked === true);
  // BLOCK 된 사람은 대기 목록에서 빠져 "BLOCK" 탭으로 간다
  // 실패하면 원인을 알 수 있게 체크칸 상태 변화를 기록 (있음/체크/잠김)
  const hist = [];
  const t0 = Date.now();
  const shownChecked = async () => {
    const st = await evaluate(`(()=>{const el=document.querySelector('input[data-block-wid="${wid}"]');return el?(el.checked?"체크":"해제")+(el.disabled?"·잠김":""):"없음"})()`);
    if (hist[hist.length - 1]?.st !== st) hist.push({ ms: Date.now() - t0, st });
    return st === "체크";
  };
  // 탭 버튼도 목록과 함께 다시 그려지므로, 보일 때까지 눌러 본다
  await clickUntil("BLOCK 탭에 표시", "#waitTabBlockBtn", shownChecked).catch(async (e) => {
    const diag = await evaluate(`JSON.stringify({tab:document.querySelector("#waitTabBlockBtn.active")?"block":"other",rows:[...document.querySelectorAll("[data-wid]")].map(r=>r.textContent.trim().slice(0,12)),cbs:[...document.querySelectorAll("input[data-block-wid]")].map(x=>x.getAttribute("data-block-wid")+":"+x.checked+(x.disabled?"(잠김)":""))})`);
    throw new Error(e.message + " · DB blockChecked=" + (await waitingBy("딜러08"))?.blockChecked + " · 화면 " + diag + " · 변화 " + hist.map((h) => `${h.ms}ms:${h.st}`).join(" → "));
  });
  await click(`input[data-block-wid="${wid}"]`);
  await waitFor("BLOCK 꺼짐", async () => (await waitingBy("딜러08"))?.blockChecked === false);
  await click("#waitTabNormalBtn");
});
await step("대기 수동 추가·삭제", async () => {
  if (await has("#waitTabNormalBtn:not(.active)")) await click("#waitTabNormalBtn");
  await evaluate(`document.getElementById("manualWaitingNameInput").value="테스트대기"`);
  await click("#addManualWaitingBtn");
  await waitFor("추가됨", async () => (await waitingNames()).includes("테스트대기"));
  await waitFor("화면에 표시", async () => !!(await widOf("테스트대기")));
  const wid = await widOf("테스트대기");
  await click(`[data-delete-wid="${wid}"]`);
  await waitFor("삭제됨", async () => !(await waitingNames()).includes("테스트대기"));
});
await step("교대 추천 창 열기 · 종류 바꾸기 · 닫기", async () => {
  await click("#openRotationSuggestBtn");
  await waitFor("교대 추천 창", () => has(".gl-insight-modal .gl-rot-filter"));
  if (!(await has(".gl-insight-modal .gl-rot-row, .gl-insight-modal .gl-insight-empty"))) throw new Error("추천 목록이 비어 있음");
  const rows = () => evaluate(`document.querySelectorAll(".gl-insight-modal .gl-rot-row").length`);
  const before = await rows();
  // 빈 Seat 채우기 끄기 → 다시 켜기 (창이 새로 그려지고 원래대로)
  for (let i = 0; i < 2; i++) {
    await evaluate(`(()=>{const el=document.querySelector('input[data-rot-filter="fill"]');el.checked=!el.checked;el.dispatchEvent(new Event("change",{bubbles:true}))})()`);
    await sleep(200);
  }
  if ((await rows()) !== before) throw new Error(`종류를 되돌렸는데 줄 수가 다름 (${before} → ${await rows()})`);
  await click(".gl-insight-modal [data-insight-close]");
  await waitFor("창 닫힘", async () => !(await has(".gl-insight-modal")));
});
await step("오늘 근무 요약 창 · 정렬 · 엑셀 내보내기", async () => {
  await send("Browser.setDownloadBehavior", { behavior: "deny" });
  await click("#openWorkSummaryBtn");
  await waitFor("근무 요약 창", () => has(".gl-insight-modal .gl-ws-table, .gl-insight-modal .gl-insight-empty"));
  if (await has(".gl-insight-modal [data-ws-sort]")) {
    await click('.gl-insight-modal [data-ws-sort="name"]');
    await waitFor("이름순 정렬", () => has('.gl-insight-modal [data-ws-sort="name"].is-active'));
  }
  await click("#glWsExportBtn");
  await waitFor("내보내기 끝", () => evaluate(`(()=>{const b=document.getElementById("glWsExportBtn");return !!b&&!b.disabled&&/내려받았습니다/.test(document.body.innerText)})()`), 20000);
  await click(".gl-insight-modal [data-insight-close]");
  await waitFor("창 닫힘", async () => !(await has(".gl-insight-modal")));
});
await step("좌석 추가 (Seat 배치 칸에서 만들기)", async () => {
  const before = (await list("global_seats")).length;
  await click("#addSeatToolbarBtn");
  await waitFor("배치 칸", () => has(".gl-place-cell[data-place-x]"));
  await evaluate(`(()=>{const c=document.querySelector(".gl-place-cell[data-place-x]");const r=c.getBoundingClientRect();
    for (const t of ["pointerdown","pointerup","click"]) c.dispatchEvent(new (t==="click"?MouseEvent:PointerEvent)(t,{bubbles:true,clientX:r.x+4,clientY:r.y+4}));})()`);
  await waitFor("만들기 창", () => has(".gl-place-pop input[name=label]"));
  await evaluate(`document.querySelector(".gl-place-pop input[name=label]").value="99"`);
  await click(`.gl-place-pop button[type=submit]`);
  await waitFor("DB 반영", async () => (await list("global_seats")).length === before + 1 && (await list("global_seats")).some((s) => s.label === "99"));
});
await step("좌석 삭제 (방금 만든 99)", async () => {
  await sleep(800);
  const s = (await list("global_seats")).find((x) => x.label === "99");
  await waitFor("삭제 버튼", () => has(`[data-delete-seat="${s.seatId}"]`));
  await click(`[data-delete-seat="${s.seatId}"]`);
  await waitFor("DB 반영", async () => !(await list("global_seats")).some((x) => x.label === "99"));
});

// 지금 대기 중(BLOCK·근무 전 아님)이고 계정이 있는 사람 — 앞 단계 결과에 기대지 않게 DB 에서 고른다
const freeWaiting = async (skip = []) =>
  (await list("global_waiting")).filter((w) => !w.blockChecked && !w.preShift && w.uid && !skip.includes(w.name)).map((w) => w.name);
const seatBox = (sid) => `.pc-canvas .seat-box[data-seat-id="${sid}"]`;
// 밀어내기 교대 — Seat 1 ▶ 2 ▶ 3 체인 (딜러01·02·03 근무 중)
const ROT = `tournaments/${TID}/global_waiting_meta/rotationChains`;
const fsValue = (v) =>
  v === null ? { nullValue: null }
  : typeof v === "boolean" ? { booleanValue: v }
  : typeof v === "number" ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v })
  : typeof v === "string" ? { stringValue: v }
  : Array.isArray(v) ? { arrayValue: { values: v.map(fsValue) } }
  : { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fsValue(x)])) } };
async function putDoc(path, data) {
  const r = await fetch(`${FS}/${path}`, { method: "PATCH", headers: { Authorization: "Bearer owner", "Content-Type": "application/json" }, body: JSON.stringify({ fields: fsValue(data).mapValue.fields }) });
  if (!r.ok) throw new Error(`쓰기 실패 ${path}: ${r.status}`);
}
await step("밀어내기 설정 창 · 체인 BLOCK 켜기·끄기", async () => {
  await putDoc(ROT, { enabled: true, chains: { A: { name: "체인 A", seatIds: ["seat_t01", "seat_t02", "seat_t03"], enabled: true, updatedAt: Date.now() } }, blockedSeats: {}, updatedAt: Date.now() });
  await sleep(1500); // 앱이 새 설정을 받아 올 시간
  await click("#openRotationSettingsBtn");
  await waitFor("체인 A 표시", () => has('[data-chips="A"] [data-chip="A|seat_t01"]')).catch(async (e) => {
    throw new Error(e.message + " · 화면 " + (await evaluate(`[...document.querySelectorAll("[role=dialog]")].map(d=>d.className+": "+d.innerText.slice(0,160).replace(/\\s+/g," ")).join(" | ")||"창 없음"`)));
  });
  await click('[data-rc-block="A"]');
  await waitFor("BLOCK 켜짐", async () => (await getDoc(ROT))?.chains?.A?.blocked === true);
  await waitFor("버튼 다시 그려짐", () => has('[data-rc-block="A"].is-on'));
  await click('[data-rc-block="A"]');
  await waitFor("BLOCK 꺼짐", async () => (await getDoc(ROT))?.chains?.A?.blocked === false);
  await waitFor("체인 없는 Seat", () => has('[data-rc-seat-block="seat_t09"]'));
  await click('[data-rc-seat-block="seat_t09"]');
  await waitFor("Seat 9 BLOCK", async () => (await getDoc(ROT))?.blockedSeats?.seat_t09 === true);
  await waitFor("버튼 다시 그려짐", () => has('[data-rc-seat-block="seat_t09"].is-blocked'));
  await click('[data-rc-seat-block="seat_t09"]');
  await waitFor("Seat 9 해제", async () => (await getDoc(ROT))?.blockedSeats?.seat_t09 === undefined);
  await click(".gl-insight-modal [data-rc-close]");
  await waitFor("창 닫힘", async () => !(await has(".gl-insight-modal")));
});
await step("밀어내기 교대 — 대기자 → ▶ Seat 1 즉시확인 → 1·2·3 한 칸씩, 딜러03 대기로", async () => {
  const W = "딜러09";
  const wid = await widOf(W);
  if (!wid) throw new Error("대기 줄 없음");
  const t1 = Number((await seatBy("seat_t01"))?.seatedAt) || 0;
  const t2 = Number((await seatBy("seat_t02"))?.seatedAt) || 0;
  await click(`[data-wid="${wid}"]`);
  await sleep(300);
  await click(`[data-assign-seat="seat_t01"]`);
  await sleep(300);
  await click("#waitConfirmAssignNowBtn");
  const state = async () => [await seatBy("seat_t01"), await seatBy("seat_t02"), await seatBy("seat_t03")].map((s) => s?.person).join(",");
  await waitFor("DB 반영", async () => (await state()) === `${W},딜러01,딜러02` && (await waitingNames()).includes("딜러03") && !(await waitingNames()).includes(W), 30000).catch(async (e) => {
    throw new Error(`${e.message} · 지금 Seat1~3=${await state()} · 대기=${(await waitingNames()).join(",")}`);
  });
  // 밀린 사람은 근무 시작 시각을 그대로 가지고 간다(초록 0분으로 돌아가지 않게)
  const s2 = Number((await seatBy("seat_t02"))?.seatedAt) || 0;
  const s3 = Number((await seatBy("seat_t03"))?.seatedAt) || 0;
  if (!t1 || s2 !== t1 || s3 !== t2) throw new Error(`밀린 사람 착석 시각이 바뀜 · Seat2 ${s2} (원래 ${t1}) · Seat3 ${s3} (원래 ${t2})`);
});
// 배치확인(예약)으로 체인 교대 — 옮겨 갈 딜러 알림에 머리 Seat 정보가 남아야 서버가 공개 시점(5분)에 보낸다.
// (없으면 옮겨 갈 자리에 아직 앞사람이 있어 not_on_seat 로 건너뛰고 10분 확정 뒤에야 나갔다 — 2026-12-31)
await step("밀어내기 예약 — 옮겨 갈 딜러 알림에 체인 표시 → 교대 취소하면 원래 자리로 되돌림", async () => {
  if (await has("#waitTabNormalBtn:not(.active)")) await click("#waitTabNormalBtn");
  const [B] = await freeWaiting();
  if (!B) throw new Error("대기자 없음");
  const s1 = await seatBy("seat_t01");
  const s2 = await seatBy("seat_t02");
  await waitFor("대기 줄 표시", async () => !!(await widOf(B)), 15000); // 앞 단계 직후 대기 목록이 다시 그려지는 중일 수 있다
  await click(`[data-wid="${await widOf(B)}"]`);
  await sleep(300);
  await click(`[data-assign-seat="seat_t01"]`);
  await sleep(300);
  await click("#waitConfirmAssignBtn");
  await waitFor("교대 예정 + 체인 계획", async () => {
    const h = await seatBy("seat_t01");
    return h?.incomingPerson === B && h?.rotationChain && Array.isArray(h.rotationChain.movers) && h.rotationChain.movers.length >= 1;
  }, 30000);
  const head = await seatBy("seat_t01");
  const want = [[s1.personUid, "seat_t02"], [s2.personUid, "seat_t03"]];
  await waitFor("옮겨 갈 딜러 알림에 체인 표시", async () => {
    for (const [uid, to] of want) {
      const n = await getDoc(`layout_notifications/${uid}`);
      if (!n || n.seatId !== to || n.seatChanged !== true) return false;
      if (!String(n.chainHeadPath || "").endsWith(`/global_seats/${head._id}`)) return false;
      if (Number(n.chainForIncomingAt) !== Number(head.incomingAt)) return false;
    }
    return true;
  }, 20000).catch(async (e) => {
    const n = await getDoc(`layout_notifications/${want[0][0]}`);
    throw new Error(`${e.message} · 알림 seatId=${n?.seatId} chainHeadPath=${n?.chainHeadPath} forAt=${n?.chainForIncomingAt} head=${head._id}/${head.incomingAt}`);
  });
  await sleep(800);
  await evaluate(`(()=>{const b=document.querySelector(${JSON.stringify(seatBox("seat_t01"))});b.scrollIntoView({block:"center"});b.click();b.click();})()`);
  await waitFor("교대 취소 · 체인 계획 지움 · 알림 되돌림", async () => {
    const h = await seatBy("seat_t01");
    if (!isEmpty(h?.incomingPerson) || h?.rotationChain) return false;
    const n = await getDoc(`layout_notifications/${want[0][0]}`);
    return n?.seatId === "seat_t01" && n?.acknowledged === true && !n?.chainHeadPath;
  }, 20000);
  await putDoc(ROT, { enabled: false, chains: {}, blockedSeats: {}, updatedAt: Date.now() });
});
// 대기 자동 정리·복구 (통합 배치도를 연 관리자 화면이 출석 기록을 보고 고친다)
await step("자동 복구 — 출석은 대기인데 대기 줄이 지워지면 다시 생김 (딜러10)", async () => {
  const r = await fetch(`${FS}/tournaments/${TID}/global_waiting/w_test-dealer-10`, { method: "DELETE", headers: { Authorization: "Bearer owner" } });
  if (!r.ok) throw new Error("대기 줄 지우기 실패 " + r.status);
  // 출석 기록이 바뀔 때 화면이 출석과 대기를 다시 맞춘다. 바로 앞 단계에서 이 화면이 직접 저장했으면
  // 잠깐(저장 직후 보호 시간) 복구를 미루므로, 출석 기록을 몇 초마다 다시 건드려 본다.
  const att = await getDoc(`dealer_attendance/${TID}__test-dealer-10`);
  let lastPoke = 0;
  await waitFor("대기 줄 다시 생김", async () => {
    if ((await waitingNames()).includes("딜러10")) return true;
    if (Date.now() - lastPoke > 4000) {
      lastPoke = Date.now();
      await putDoc(`dealer_attendance/${TID}__test-dealer-10`, { ...att, statusChangedAt: Date.now() });
    }
    return false;
  }, 45000).catch(async (e) => {
    throw new Error(e.message + " · 화면 대기에 딜러10 " + ((await widOf("딜러10")) ? "보임" : "안 보임"));
  });
});
await step("자동 정리 — 퇴근 처리된 사람은 대기에서 빠짐 (딜러11)", async () => {
  const now = Date.now();
  const att = await getDoc(`dealer_attendance/${TID}__test-dealer-11`);
  await putDoc(`dealer_attendance/${TID}__test-dealer-11`, { ...att, status: "checked_out", checkedOutAt: now, statusChangedAt: now });
  await waitFor("대기에서 빠짐", async () => !(await waitingNames()).includes("딜러11"), 20000);
  await sleep(2500); // 복구 쪽이 퇴근한 사람을 되살리지 않는지
  if ((await waitingNames()).includes("딜러11")) throw new Error("퇴근했는데 대기로 되살아남");
});
await step("Seat 번호 바꾸기 (10 → 10A → 10)", async () => {
  const rename = async (to) => {
    await waitFor("이름 바꾸기 버튼", () => has('[data-rename-seat="seat_t10"]'));
    await click('[data-rename-seat="seat_t10"]');
    await waitFor("Seat 수정 창", () => evaluate(`document.getElementById("globalSeatEditLabel")?.value === "${to === "10A" ? "10" : "10A"}"`));
    await evaluate(`(()=>{const el=document.getElementById("globalSeatEditLabel");el.value=${JSON.stringify(to)};el.dispatchEvent(new Event("input",{bubbles:true}))})()`);
    await click("#globalSeatEditSave");
    await waitFor(`DB 라벨 ${to}`, async () => (await seatBy("seat_t10"))?.label === to);
    await sleep(800);
  };
  await rename("10A");
  await rename("10");
});
await step("Seat 여러 개 카드 바꾸기 (13·14 SIDE → MAIN)", async () => {
  if ((await seatBy("seat_t13"))?.currentEventId !== "ev-side") throw new Error("시작 상태가 SIDE 가 아님");
  // 13 은 그냥 클릭(다른 선택 지움), 14 는 Ctrl+클릭으로 더한다
  for (const [sid, ctrl] of [["seat_t13", false], ["seat_t14", true]]) {
    await evaluate(`document.querySelector('.seat-box[data-seat-id="${sid}"]').dispatchEvent(new MouseEvent("click",{bubbles:true,ctrlKey:${ctrl}}))`);
    await sleep(400);
  }
  await click("[data-bulk-card]");
  await waitFor("카드 목록", () => has('.gl-bulk-card-modal [data-bc-pick="ev-main"]'));
  if (!(await evaluate(`/Seat 2개/.test(document.querySelector(".gl-bulk-card-modal .gl-insight-modal__title").textContent)`))) throw new Error("선택한 Seat 수가 2개가 아님: " + (await evaluate(`document.querySelector(".gl-bulk-card-modal .gl-insight-modal__title").textContent`)));
  await click('.gl-bulk-card-modal [data-bc-pick="ev-main"]');
  await waitFor("DB 반영", async () => {
    const all = await list("global_seats");
    const of = (sid) => all.filter((s) => s.seatId === sid);
    return ["seat_t13", "seat_t14"].every((sid) => of(sid).length === 1 && of(sid)[0].currentEventId === "ev-main");
  }, 20000).catch(async (e) => {
    const all = await list("global_seats");
    throw new Error(e.message + " · " + all.filter((s) => s.seatId === "seat_t13" || s.seatId === "seat_t14").map((s) => `${s._id}:${s.currentEventId}`).join(", "));
  });
});
await step("TV 모드 열기 · 시계·대기 순서 표시 · Esc 로 닫기", async () => {
  await click("#openTvModeBtn");
  await waitFor("TV 화면", () => has(".gl-tv .gl-tv__clock"));
  await waitFor("시계·대기 순서", () => evaluate(`document.querySelector(".gl-tv__clock").textContent.trim().length>0 && document.querySelectorAll(".gl-tv__waiting li").length>0`)).catch(async (e) => {
    throw new Error(e.message + " · " + (await evaluate(`document.querySelector(".gl-tv")?.innerText.slice(0,200).replace(/\\s+/g," ")`)));
  });
  const shown = await evaluate(`document.querySelectorAll(".gl-tv__waiting li").length`);
  const inDb = (await list("global_waiting")).filter((w) => !w.blockChecked && !w.preShift).length;
  if (shown !== inDb) throw new Error(`대기 순서 ${shown}명 · DB 대기 ${inDb}명`);
  await evaluate(`document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))`);
  await waitFor("TV 닫힘", async () => !(await has(".gl-tv")));
});

await step("배치확인(예약) — 근무 중 Seat 4 에 교대 예정 → Seat 두 번 눌러 교대 취소", async () => {
  if (await has("#waitTabNormalBtn:not(.active)")) await click("#waitTabNormalBtn");
  const [B] = await freeWaiting();
  if (!B) throw new Error("대기자 없음");
  const sitting = (await seatBy("seat_t04"))?.person;
  await click(`[data-wid="${await widOf(B)}"]`);
  await sleep(300);
  await click(`[data-assign-seat="seat_t04"]`);
  await sleep(300);
  await click("#waitConfirmAssignBtn");
  await waitFor("교대 예정 저장", async () => (await seatBy("seat_t04"))?.incomingPerson === B && (await seatBy("seat_t04"))?.person === sitting);
  await sleep(800);
  await evaluate(`(()=>{const b=document.querySelector(${JSON.stringify(seatBox("seat_t04"))});b.scrollIntoView({block:"center"});b.click();b.click();})()`);
  await waitFor("교대 취소 · 대기로 복귀", async () => isEmpty((await seatBy("seat_t04"))?.incomingPerson) && (await seatBy("seat_t04"))?.person === sitting && (await waitingNames()).includes(B));
});
await step("대기 줄을 빈 Seat 8 로 끌어다 놓기 → 배치확인", async () => {
  const [B] = await freeWaiting();
  const wid = await widOf(B);
  const ok = await evaluate(`(()=>{const row=document.querySelector('.wait-panel-row[data-wid="${wid}"][draggable="true"]');const box=document.querySelector(${JSON.stringify(seatBox("seat_t08"))});
    if(!row||!box)return "row:"+!!row+" box:"+!!box;box.scrollIntoView({block:"center"});const dt=new DataTransfer();const r=box.getBoundingClientRect();const at={bubbles:true,cancelable:true,dataTransfer:dt,clientX:r.x+r.width/2,clientY:r.y+r.height/2};
    row.dispatchEvent(new DragEvent("dragstart",at));box.dispatchEvent(new DragEvent("dragenter",at));box.dispatchEvent(new DragEvent("dragover",at));box.dispatchEvent(new DragEvent("drop",at));row.dispatchEvent(new DragEvent("dragend",at));return "ok"})()`);
  if (ok !== "ok") throw new Error("끌기 대상 없음 · " + ok);
  await waitFor("임시 배치 표시", () => has("#waitConfirmAssignBtn"));
  await click("#waitConfirmAssignBtn");
  await waitFor("DB 반영 (Seat 8 에 앉음 또는 교대 예정)", async () => {
    const s = await seatBy("seat_t08");
    return s?.person === B || s?.incomingPerson === B;
  });
});
await step("대기 딜러 호출 → 호출 기록 저장", async () => {
  const [B] = await freeWaiting();
  const w = await waitingBy(B);
  const wid = await widOf(B);
  await click(`[data-call-wid="${wid}"]`);
  await waitFor("layout_calls 저장", async () => !!(await getDoc(`layout_calls/${w.uid}`)));
  await waitFor("버튼 '호출됨'", () => evaluate(`/호출됨/.test(document.querySelector('[data-call-wid="${wid}"]')?.textContent||"")`));
});
await step("근무 전 → 근무 시작 (딜러12)", async () => {
  await click("#waitTabPreShiftBtn");
  const wid = (await waitingBy("딜러12"))?._id;
  await waitFor("근무 시작 버튼", () => has(`[data-preshift-start="${wid}"]`));
  await click(`[data-preshift-start="${wid}"]`);
  await waitFor("DB 반영 (근무 전 해제)", async () => (await waitingBy("딜러12"))?.preShift !== true);
  await click("#waitTabNormalBtn");
  await waitFor("대기 탭에 표시", async () => !!(await widOf("딜러12")));
});
// 진짜 마우스 입력(CDP)으로 누르고 있기 — 가짜 PointerEvent 는 setPointerCapture 가 거부한다
async function longPress(sel) {
  const at = await evaluate(`(()=>{const b=document.querySelector(${JSON.stringify(sel)});b.scrollIntoView({block:"center"});const r=b.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: at.x, y: at.y });
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x: at.x, y: at.y, button: "left", clickCount: 1 });
  await sleep(800);
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: at.x, y: at.y, button: "left", clickCount: 1 });
}
await step("Seat 5 길게 누르기 → 비상 → Break 로 바꾸기 → 해제", async () => {
  for (const [kind, want] of [["emergency", "emergency"], ["break", "break"], ["break", ""]]) {
    await longPress(seatBox("seat_t05"));
    await waitFor("비상/Break 창", () => has(`[data-kind="${kind}"]`));
    await click(`[data-kind="${kind}"]`);
    await waitFor(`alertKind=${want || "없음"}`, async () => String((await seatBy("seat_t05"))?.alertKind || "") === want);
    await waitFor("창 닫힘", async () => !(await has(`[data-kind]`)));
    await sleep(900);
  }
});
await step("Seat 기록 창 → 예전 딜러로 복원 (Seat 7)", async () => {
  if (!isEmpty((await seatBy("seat_t07"))?.person)) await click(`[data-clear-seat="seat_t07"]`);
  await waitFor("Seat 7 비어 있음", async () => isEmpty((await seatBy("seat_t07"))?.person));
  await sleep(800);
  await evaluate(`document.querySelector('${seatBox("seat_t07")} [data-seat-history]')?.scrollIntoView({block:"center"})`);
  await click(`${seatBox("seat_t07")} [data-seat-history]`);
  await waitFor("복원 버튼", () => has("[data-restore-history-idx]"));
  const who = await evaluate(`document.querySelector("[data-restore-history-idx]").closest("li").querySelector(".global-seat-history-name").textContent.trim()`);
  await click("[data-restore-history-idx]");
  await waitFor(`Seat 7 = ${who}`, async () => (await seatBy("seat_t07"))?.person === who);
});
await step("인수인계 메모 저장", async () => {
  await click("#opsNoteBtn");
  await waitFor("메모 창", () => evaluate(`!!document.querySelector("textarea")&&[...document.querySelectorAll("textarea")].some(t=>t.offsetParent)`));
  await evaluate(`(()=>{const t=[...document.querySelectorAll("textarea")].find(t=>t.offsetParent);t.value="테스트 메모";t.dispatchEvent(new Event("input",{bubbles:true}))})()`);
  await evaluate(`[...document.querySelectorAll("button")].find(b=>b.offsetParent&&b.textContent.trim()==="저장").click()`);
  await waitFor("DB 반영", async () => JSON.stringify(await getDoc(`tournaments/${TID}/ops_private/handoff`) || {}).includes("테스트 메모"));
});
await step("TOPIC 공지 저장 → 비우기", async () => {
  for (const text of ["테스트 공지", ""]) {
    await evaluate(`window.prompt=()=>${JSON.stringify(text)}`);
    await click("#topicEditBtn");
    await waitFor(`topicText="${text}"`, async () => String((await getDoc(`tournaments/${TID}`))?.topicText || "") === text);
  }
});

// ---------- 시나리오: index (딜러) ----------
const D13 = `dealer_attendance/${TID}__test-dealer-13`;
await loginAs("dealer13@hanpit.test");
await send("Page.navigate", { url: `${BASE}/index.html?tournamentId=${TID}` });
await step("딜러 출근하기", async () => {
  await waitFor("출근 버튼", () => evaluate(`!!document.querySelector('[data-self-action="waiting"]:not([disabled])')`), 20000);
  await click(`[data-self-action="waiting"]`);
  await waitFor("DB 반영", async () => (await getDoc(D13))?.status === "waiting");
});
await step("딜러 근무 합계 창 열기", async () => {
  await waitFor("근무 합계 버튼", () => has("[data-show-work-summary]"));
  await click("[data-show-work-summary]");
  await waitFor("창 열림", async () => (await isShown("#workSummaryModal")) && (await evaluate(`document.getElementById("workSummaryBody").textContent.length>0`)));
  await click("#closeWorkSummaryBtn");
});
await step("딜러 퇴근하기", async () => {
  await clickUntil("DB 반영", `[data-self-action="checked_out"]:not([disabled])`, async () => (await getDoc(D13))?.status === "checked_out");
});

// ---------- 시나리오: 허브 프로필 (대기 중 딜러) ----------
// 앞 단계에서 누가 대기에 남았는지 달라지므로, 지금 대기 중인 딜러 계정으로 들어간다 (uid test-dealer-NN → dealerNN@)
const nickUid = (await list("global_waiting")).find((w) => /^test-dealer-\d+$/.test(String(w.uid || "")) && !w.preShift)?.uid || "test-dealer-07";
await loginAs(`dealer${nickUid.split("-").pop()}@hanpit.test`);
await step("닉네임 바꾸면 대기 명단 이름도 바뀜 (대기 중 딜러)", async () => {
  await waitFor("Profile 버튼", () => has("#profileBtn"), 15000);
  await click("#profileBtn");
  await waitFor("프로필 창", () => evaluate(`!!document.getElementById("profileNickname")&&document.getElementById("profileNickname").offsetParent!==null`));
  await evaluate(`(()=>{const i=document.getElementById("profileNickname");i.value="딜러칠";i.dispatchEvent(new Event("input",{bubbles:true}))})()`);
  await click("#saveProfileBtn");
  await waitFor("대기 행 이름", async () => !!(await waitingBy("딜러칠")), 15000);
});

// ---------- 시나리오: index (관리자) ----------
await loginAs("admin@hanpit.test");
await send("Page.navigate", { url: `${BASE}/index.html?tournamentId=${TID}` });
await step("관리자 — 딜러 운영 칸 펼치고 딜러 근무 합계 열기", async () => {
  await waitFor("딜러 운영 칸", () => has("[data-dealer-toggle]"), 20000);
  if (!(await has("[data-admin-work-summary]"))) await click("[data-dealer-toggle]");
  await waitFor("근무 합계 버튼", () => has("[data-admin-work-summary]"));
  await click("[data-admin-work-summary]");
  await waitFor("창 열림", async () => (await isShown("#workSummaryModal")) && (await evaluate(`document.getElementById("workSummaryBody").textContent.length>0`)));
  await click("#closeWorkSummaryBtn");
});
await step("관리자 — 근무 합계에서 인건비 저장 (시급 + 추가 항목)", async () => {
  const uid = await evaluate(`document.querySelector("[data-admin-work-summary]")?.getAttribute("data-admin-uid")||""`);
  if (!uid) throw new Error("근무 합계 버튼의 딜러를 못 찾음");
  await click("[data-admin-work-summary]");
  await waitFor("인건비 칸", () => has("#workSummaryBody [data-pay-hourly]"), 15000);
  const setVal = (sel, v) => evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(sel)});el.value=${JSON.stringify(String(v))};el.dispatchEvent(new Event("input",{bubbles:true}));el.dispatchEvent(new Event("change",{bubbles:true}))})()`);
  await setVal("#workSummaryBody [data-pay-hourly]", 15000);
  await click("#workSummaryBody [data-pay-extra-add]");
  await waitFor("추가 항목 줄", () => has("#workSummaryBody [data-pay-extra-row] [data-extra-label]"));
  await setVal("#workSummaryBody [data-pay-extra-row]:last-child [data-extra-label]", "교통비");
  await setVal("#workSummaryBody [data-pay-extra-row]:last-child [data-extra-amount]", 5000);
  await click("#workSummaryBody [data-pay-save]");
  await waitFor("DB 반영", async () => {
    const p = await getDoc(`tournaments/${TID}/dealer_pay_profiles/${uid}`);
    return p?.hourlyRate === 15000 && (p.extras || []).some((x) => x.label === "교통비" && x.amount === 5000);
  }).catch(async (e) => {
    throw new Error(e.message + " · DB " + JSON.stringify(await getDoc(`tournaments/${TID}/dealer_pay_profiles/${uid}`)));
  });
  await click("#closeWorkSummaryBtn");
});
await step("관리자 — 전체 배치도 열기 · 맵 편집 Seat 추가 · 저장", async () => {
  await putDoc("layout_shared/floor_map", { seats: [{ id: "1", label: "1", x: 60, y: 60 }, { id: "2", label: "2", x: 124, y: 60 }, { id: "3", label: "3", x: 188, y: 60 }] });
  await click("#seatMapBtn");
  await waitFor("배치도 3석", () => evaluate(`document.getElementById("seatMapModal").classList.contains("show") && document.querySelectorAll("#seatMapCanvas .map-seat").length===3`));
  await click("#seatMapOpenEditorBtn");
  await waitFor("편집 칸", () => evaluate(`document.querySelectorAll("#seatMapCanvas .map-seat[data-seat-id]").length===3`));
  await click("#addSeatBtn");
  await waitFor("4석", () => evaluate(`document.querySelectorAll("#seatMapCanvas .map-seat[data-seat-id]").length===4`));
  await click("#saveMapBtn");
  await waitFor("DB 반영", async () => ((await getDoc("layout_shared/floor_map"))?.seats || []).length === 4).catch(async (e) => {
    throw new Error(e.message + " · DB " + ((await getDoc("layout_shared/floor_map"))?.seats || []).length + "석");
  });
  await waitFor("보기 화면 4석", () => evaluate(`document.querySelectorAll("#seatMapCanvas .map-seat").length===4 && !document.querySelector("#seatMapCanvas .map-seat[data-seat-id]")`));
  await click("#seatMapCloseBtn");
});
await step("관리자 — 인건비 페이지 · 시간 표 · 이름 검색 · 엑셀", async () => {
  await send("Page.navigate", { url: `${BASE}/payroll.html?tournamentId=${TID}` });
  const rows = () => evaluate(`document.querySelectorAll("#payrollTableBody tbody tr").length`);
  await waitFor("인건비 표", async () => (await rows()) > 0, 20000).catch(async (e) => {
    throw new Error(e.message + " · " + (await evaluate(`document.getElementById("payrollTableBody")?.innerText.slice(0,160).replace(/\\s+/g," ")`)));
  });
  await click('[data-payroll-view="hours"]');
  await waitFor("시간 표", () => evaluate(`!!document.querySelector('[data-payroll-view="hours"].active, [data-payroll-view="hours"][aria-selected="true"]')`));
  if (!((await rows()) > 0)) throw new Error("시간 표가 비어 있음");
  await evaluate(`(()=>{const el=document.getElementById("payrollTableSearch");el.value="딜러13";el.dispatchEvent(new Event("input",{bubbles:true}))})()`);
  await waitFor("검색 결과 1명", async () => (await evaluate(`[...document.querySelectorAll("#payrollTableBody tbody tr")].filter(tr=>/딜러/.test(tr.textContent)).length`)) === 1);
  const label = await evaluate(`document.getElementById("payrollExportBtn").textContent`);
  await click("#payrollExportBtn");
  await sleep(500);
  await waitFor("내보내기 끝", () => evaluate(`document.getElementById("payrollExportBtn").textContent===${JSON.stringify(label)}`), 20000);
});

// ---------- 시나리오: hub (시스템 관리자) ----------
const sysEmail = (readFileSync(new URL("../../js/app_config.js", import.meta.url), "utf8").match(/ADMIN_EMAILS\s*=\s*\[\s*"([^"]+)"/) || [])[1];
const U14 = "users/test-dealer-14";
await loginAs(sysEmail);
await step("허브 관리 창 열기 · 사용자 목록", async () => {
  await waitFor("관리 버튼", () => evaluate(`!!document.querySelector("#adminBtn:not(.hidden)")`), 20000);
  await click("#adminBtn");
  await waitFor("창 열림", () => isShown("#adminModal"));
  await waitFor("사용자 목록", () => has('[data-action="openManage"][data-uid="test-dealer-14"]'), 15000);
  await evaluate(`(()=>{const s=document.getElementById("adminEventSelect");s.value=${JSON.stringify(TID)};s.dispatchEvent(new Event("change",{bubbles:true}))})()`);
  await click('[data-action="openManage"][data-uid="test-dealer-14"]');
  await waitFor("유저 관리 창", () => isShown("#userManageModal"));
});
await step("허브 — 코드 제거 · 다시 부여", async () => {
  await click("#manageRemoveCodeBtn");
  await waitFor("코드 제거됨", async () => !(await getDoc(U14))?.accessCode);
  await sleep(500);
  await click("#manageAssignCodeBtn");
  await waitFor("코드 부여됨", async () => (await getDoc(U14))?.accessCode === "TEST1");
});
await step("허브 — 직접 허용 · 허용 해제", async () => {
  await sleep(500);
  await click("#manageAllowBtn");
  await waitFor("허용됨", async () => (await getDoc(U14))?.allowedEvents?.[TID] === true);
  await sleep(500);
  await click("#manageRevokeBtn");
  await waitFor("해제됨", async () => !(await getDoc(U14))?.allowedEvents?.[TID]);
});

// ---------- 시나리오: 교대 추천 일괄 배치 (새 데이터) ----------
// 여러 명을 한꺼번에 배치하는 동안 늦게 온 스냅샷 때문에 방금 앉힌 사람이 대기로 되살아나
// Seat·대기에 중복으로 남던 문제(2026-12-16) — 즉시확인 후 20초 동안 중복이 없어야 한다
execFileSync(process.execPath, [join(here, "seed.mjs")], { stdio: "ignore" });
await loginAs("admin@hanpit.test");
await send("Page.navigate", { url: `${BASE}/global-layout.html?tournamentId=${TID}` });
await step("교대 추천 → 전체 임시 배치 → 즉시확인 → Seat·대기 중복 없음 (20초)", async () => {
  await waitFor("대기 목록", () => has("[data-wid]"), 20000);
  await sleep(1500);
  await click("#openRotationSuggestBtn");
  await waitFor("추천 목록", () => has(".gl-insight-modal .gl-rot-row"));
  const n = await evaluate(`document.querySelectorAll(".gl-insight-modal .gl-rot-row").length`);
  if (n < 3) throw new Error(`추천이 ${n}건뿐 (여러 명 일괄 배치가 안 됨)`);
  await evaluate(`(()=>{const a=document.querySelector("input[data-rot-all]");if(a&&!a.checked)a.click()})()`);
  await click("#glRotApplyBtn");
  await waitFor("즉시확인 버튼", () => has("#waitConfirmAssignNowBtn"));
  await click("#waitConfirmAssignNowBtn");
  const dups = async () => {
    const seated = new Set();
    for (const st of await list("global_seats")) for (const k of ["person", "incomingPerson"]) if (!isEmpty(st[k]) && st[k] !== "-") seated.add(st[k]);
    return (await waitingNames()).filter((x) => seated.has(x));
  };
  await waitFor(`${n}명 앉음`, async () => (await list("global_seats")).filter((x) => !isEmpty(x.person)).length >= 6 + n, 20000);
  for (let t = 0; t < 10; t++) {
    const d = await dups();
    if (d.length) throw new Error(`${(t + 1) * 2}초째 중복: ${d.join(", ")}`);
    await sleep(2000);
  }
});

console.log(`\n동작 점검: ${passed}/${results.length} 통과`);
ws.close();
chrome.kill();
process.exit(passed === results.length ? 0 : 1);
