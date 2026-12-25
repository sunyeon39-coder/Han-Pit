#!/usr/bin/env node
/**
 * 속도 측정 — 자주 쓰는 동작이 화면·DB 에 반영되기까지 걸리는 시간을 잰다 (에뮬레이터 기준이라 네트워크
 * 지연은 거의 없음 → 여기서 느리면 앱 코드 쪽 대기·순차 처리 때문).
 *   페이지 열기(통합 배치도·index·허브·인건비), 배정 즉시확인, 비우기, BLOCK, 실행취소, 딜러 출근
 * 각 항목 RUNS 번 재서 중앙값을 보여 준다. (에뮬레이터 + emu:serve 필요, 샘플 데이터를 다시 넣음)
 * 사용: node scripts/emulator/perf.mjs   (RUNS=3, LATENCY=150 → 요청마다 150ms 지연)
 */
import { createServer } from "node:net";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const BASE = "http://localhost:5050";
const TID = "test-tournament";
const FS = "http://127.0.0.1:8080/v1/projects/demo-hanpit/databases/(default)/documents";
const RUNS = Number(process.env.RUNS || 3);
const sysEmail = (readFileSync(join(here, "../../js/app_config.js"), "utf8").match(/ADMIN_EMAILS\s*=\s*\[\s*"([^"]+)"/) || [])[1];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function plain(v) {
  if (!v) return null;
  for (const k of ["stringValue", "booleanValue", "doubleValue", "timestampValue"]) if (k in v) return v[k];
  if ("integerValue" in v) return Number(v.integerValue);
  return null;
}
async function list(col) {
  const j = await (await fetch(`${FS}/tournaments/${TID}/${col}?pageSize=300`, { headers: { Authorization: "Bearer owner" } })).json();
  return (j.documents || []).map((d) => ({ _id: d.name.split("/").pop(), ...Object.fromEntries(Object.entries(d.fields || {}).map(([k, v]) => [k, plain(v)])) }));
}
async function getDoc(path) {
  const r = await fetch(`${FS}/${path}`, { headers: { Authorization: "Bearer owner" } });
  if (r.status !== 200) return null;
  const d = await r.json();
  return Object.fromEntries(Object.entries(d.fields || {}).map(([k, v]) => [k, plain(v)]));
}

const port = await new Promise((resolve) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const chrome = spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "hanpit-perf-"))}`, "about:blank"], { stdio: "ignore" });
process.on("exit", () => { try { chrome.kill(); } catch {} });
for (let i = 0; i < 40; i++) { try { await fetch(`http://127.0.0.1:${port}/json/version`); break; } catch { await sleep(250); } }
const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0; const pending = new Map();
ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); } };
const send = (method, params = {}) => new Promise((r) => { pending.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
const ev = async (x) => (await send("Runtime.evaluate", { expression: x, returnByValue: true, awaitPromise: true }))?.result?.value;
await send("Runtime.enable"); await send("Page.enable");
// LATENCY=150 → 요청마다 150ms 지연(현장 와이파이·휴대폰 데이터 흉내) — 서버 왕복이 많은 동작이 드러난다
const LATENCY = Number(process.env.LATENCY || 0);
if (LATENCY) {
  await send("Network.enable");
  await send("Network.emulateNetworkConditions", { offline: false, latency: LATENCY, downloadThroughput: -1, uploadThroughput: -1 });
}
await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await send("Page.addScriptToEvaluateOnNewDocument", { source: `window.confirm=()=>true;window.alert=(m)=>console.log("ALERT",String(m));` });

/** fn 이 참이 될 때까지 — 걸린 ms (빠르게 확인: 30ms 간격) */
async function until(fn, ms = 20000) {
  const t0 = Date.now();
  for (;;) {
    let ok = false;
    try { ok = await fn(); } catch { ok = false; }
    if (ok) return Date.now() - t0;
    if (Date.now() - t0 > ms) return NaN;
    await sleep(30);
  }
}
async function login(email) {
  await send("Storage.clearDataForOrigin", { origin: BASE, storageTypes: "all" });
  await send("Page.navigate", { url: `${BASE}/login.html?emu=1&emuLogin=${encodeURIComponent(email)}` });
  await until(() => ev("location.pathname==='/hub.html'"), 25000);
  await sleep(800);
}
const results = new Map();
const record = (label, ms) => results.set(label, [...(results.get(label) || []), ms]);
const median = (a) => { const s = a.filter((x) => !Number.isNaN(x)).sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : NaN; };
async function open(path, readyExpr) {
  const t0 = Date.now();
  await send("Page.navigate", { url: `${BASE}${path}` });
  const ms = await until(() => ev(readyExpr), 30000);
  return Number.isNaN(ms) ? NaN : Date.now() - t0;
}
const widOf = (name) => ev(`(()=>{for(const el of document.querySelectorAll(".wait-panel-row[data-wid]")){if(el.textContent.includes(${JSON.stringify(name)}))return el.getAttribute("data-wid")}return ""})()`);
const seatBy = async (sid) => (await list("global_seats")).find((s) => s.seatId === sid);
const click = (sel) => ev(`(()=>{const el=document.querySelector(${JSON.stringify(sel)});if(!el)return false;el.click();return true})()`);
const seatShows = (sid, name) => ev(`(()=>{const b=document.querySelector('.pc-canvas .seat-box[data-seat-id="${sid}"]');return !!b&&b.textContent.includes(${JSON.stringify(name)})})()`);

for (let run = 0; run < RUNS; run++) {
  execFileSync(process.execPath, [join(here, "seed.mjs")], { stdio: "ignore" });
  await login("admin@hanpit.test");
  record("통합 배치도 열기 → 대기 목록 보임", await open(`/global-layout.html?tournamentId=${TID}`, `!!document.querySelector(".wait-panel-row[data-wid]")`));
  await sleep(1500);

  // 배정 즉시확인 (딜러07 → Seat 7)
  await click(`.wait-panel-row[data-wid="${await widOf("딜러07")}"]`);
  await sleep(150);
  await click(`[data-assign-seat="seat_t07"]`);
  await sleep(150);
  let t0 = Date.now();
  await click("#waitConfirmAssignNowBtn");
  const uiAssign = await until(() => seatShows("seat_t07", "딜러07"));
  const dbAssign = await until(async () => (await seatBy("seat_t07"))?.person === "딜러07");
  record("배정 즉시확인 → 화면 반영", uiAssign);
  record("배정 즉시확인 → 저장 완료", Date.now() - t0);
  void dbAssign;
  await sleep(1200);

  // 실행취소
  t0 = Date.now();
  await click("#globalUndoToolbarBtn:not([disabled])");
  await until(async () => { const s = await seatBy("seat_t07"); return !s?.person || s.person === "비어있음"; });
  record("실행취소 → 저장 완료", Date.now() - t0);
  await sleep(1200);

  // 비우기 (Seat 4)
  t0 = Date.now();
  await click(`[data-clear-seat="seat_t04"]`);
  const uiClear = await until(() => ev(`(()=>{const b=document.querySelector('.pc-canvas .seat-box[data-seat-id="seat_t04"]');return !!b&&!b.textContent.includes("딜러04")})()`));
  await until(async () => { const s = await seatBy("seat_t04"); return !s?.person || s.person === "비어있음"; });
  record("Seat 비우기 → 화면 반영", uiClear);
  record("Seat 비우기 → 저장 완료", Date.now() - t0);
  await sleep(1200);

  // BLOCK (딜러08)
  const w8 = await widOf("딜러08");
  t0 = Date.now();
  await click(`input[data-block-wid="${w8}"]`);
  await until(async () => (await list("global_waiting")).find((w) => w.name === "딜러08")?.blockChecked === true);
  record("BLOCK 켜기 → 저장 완료", Date.now() - t0);

  // Seat 수정 — 라벨만 (10 → 10A), 카드 바꾸기 (13 SIDE → MAIN)
  await click('[data-rename-seat="seat_t10"]');
  await until(() => ev(`document.getElementById("globalSeatEditLabel")?.value === "10"`));
  await sleep(600);
  await ev(`(()=>{const el=document.getElementById("globalSeatEditLabel");el.value="10A";el.dispatchEvent(new Event("input",{bubbles:true}))})()`);
  t0 = Date.now();
  await click("#globalSeatEditSave");
  const uiRename = await until(() => ev(`!document.querySelector("#globalSeatEditModal.global-seat-edit-modal--open") && /10A/.test(document.querySelector('.pc-canvas .seat-box[data-seat-id="seat_t10"]')?.textContent||"")`));
  await until(async () => (await seatBy("seat_t10"))?.label === "10A");
  record("Seat 라벨 수정 → 창 닫히고 화면 반영", uiRename);
  record("Seat 라벨 수정 → 저장 완료", Date.now() - t0);
  await sleep(1200);

  await click('[data-rename-seat="seat_t13"]');
  await until(() => ev(`!!document.querySelector('#globalSeatEditEventList li[data-event-id="ev-main"]')`));
  await sleep(300);
  await click('#globalSeatEditEventList li[data-event-id="ev-main"]');
  t0 = Date.now();
  await click("#globalSeatEditSave");
  const uiMove = await until(() => ev(`!document.querySelector("#globalSeatEditModal.global-seat-edit-modal--open")`));
  await until(async () => { const all = (await list("global_seats")).filter((x) => x.seatId === "seat_t13"); return all.length === 1 && all[0].currentEventId === "ev-main"; });
  record("Seat 카드 바꾸기 → 창 닫힘", uiMove);
  record("Seat 카드 바꾸기 → 저장 완료", Date.now() - t0);
  await sleep(1200);

  // index / 허브 / 인건비 열기 (관리자)
  record("index 열기(관리자) → 이벤트 카드 보임", await open(`/index.html?tournamentId=${TID}`, `!!document.querySelector("[data-event-id], .event-card")`));
  record("인건비 열기 → 표 보임", await open(`/payroll.html?tournamentId=${TID}`, `!!document.querySelector("table tbody tr, .payroll-empty")`));
  record("허브 열기(관리자) → 대회 카드 보임", await open(`/hub.html`, `!!document.querySelector("[data-tournament-id], .tournament-card, .hub-tournament")`));

  // 딜러 출근 (딜러13)
  await login("dealer13@hanpit.test");
  record("index 열기(딜러) → 출근 버튼 누를 수 있음", await open(`/index.html?tournamentId=${TID}`, `!!document.querySelector('[data-self-action="waiting"]:not([disabled])')`));
  t0 = Date.now();
  await click(`[data-self-action="waiting"]`);
  await until(async () => (await getDoc(`dealer_attendance/${TID}__test-dealer-13`))?.status === "waiting");
  record("딜러 출근 → 저장 완료", Date.now() - t0);
  const tq = await until(async () => (await list("global_waiting")).some((w) => w.uid === "test-dealer-13"));
  record("딜러 출근 → 대기 줄 생김", Date.now() - t0);
  void tq;
  record("통합 배치도 열기(딜러) → Seat 보임", await open(`/global-layout.html?tournamentId=${TID}`, `!!document.querySelector(".pc-canvas .seat-box[data-seat-id]")`));
  void sysEmail;
}

console.log(`\n속도 측정 (중앙값, ${RUNS}회${LATENCY ? `, 요청 지연 ${LATENCY}ms` : ""})`);
for (const [label, arr] of results) {
  const m = median(arr);
  console.log(`  ${Number.isNaN(m) ? "  시간 초과" : String(m).padStart(6) + "ms"}  ${label}   [${arr.map((x) => (Number.isNaN(x) ? "×" : x)).join(", ")}]`);
}
chrome.kill();
process.exit(0);
