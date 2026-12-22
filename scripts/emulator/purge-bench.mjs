#!/usr/bin/env node
/**
 * 대회 삭제 시간 측정 — 대량 데이터(출퇴근 로그·변경 기록·Seat 이력)를 넣고 허브에서 실제로
 * 「대회 삭제」를 눌러 걸린 시간과 남은 데이터를 본다. (에뮬레이터 + emu:serve 필요, 샘플 데이터를 다시 넣음)
 * 사용: node scripts/emulator/purge-bench.mjs   (N_LOGS=3000 N_AUDIT=1000 N_ARCH=500, BLOCK_FN=1 → 서버 호출 막고 브라우저 삭제)
 */
import { createServer } from "node:net";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const BASE = "http://localhost:5050";
const TID = "test-tournament";
const PROJ = "projects/demo-hanpit/databases/(default)";
const FS = `http://127.0.0.1:8080/v1/${PROJ}/documents`;
const N_LOGS = Number(process.env.N_LOGS || 3000);
const N_AUDIT = Number(process.env.N_AUDIT || 1000);
const N_ARCH = Number(process.env.N_ARCH || 500);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sysEmail = (readFileSync(join(ROOT, "js/app_config.js"), "utf8").match(/ADMIN_EMAILS\s*=\s*\[\s*"([^"]+)"/) || [])[1];

execFileSync(process.execPath, [join(ROOT, "scripts/emulator/seed.mjs")], { stdio: "ignore" });
async function commit(writes) {
  for (let i = 0; i < writes.length; i += 500) {
    const r = await fetch(`http://127.0.0.1:8080/v1/${PROJ}/documents:commit`, { method: "POST", headers: { Authorization: "Bearer owner", "Content-Type": "application/json" }, body: JSON.stringify({ writes: writes.slice(i, i + 500) }) });
    if (!r.ok) throw new Error(await r.text());
  }
}
const now = Date.now();
const w = (path, fields) => ({ update: { name: `${PROJ}/documents/${path}`, fields } });
const S = (v) => ({ stringValue: String(v) }), I = (v) => ({ integerValue: String(v) });
const writes = [];
for (let i = 0; i < N_LOGS; i++) writes.push(w(`dealer_attendance_logs/bench_${i}`, { tournamentId: S(TID), uid: S("test-dealer-01"), type: S("check_in"), at: I(now - i * 1000) }));
for (let i = 0; i < N_AUDIT; i++) writes.push(w(`tournaments/${TID}/ops_audit/bench_${i}`, { at: I(now - i * 1000), text: S("bench") }));
for (let i = 0; i < N_ARCH; i++) writes.push(w(`tournaments/${TID}/global_seats_archive/bench_${i}`, { seatId: S("seat_t01"), at: I(now - i) }));
const t0 = Date.now();
await commit(writes);
console.log(`데이터 넣음: 출퇴근 로그 ${N_LOGS} · 변경 기록 ${N_AUDIT} · Seat 이력 ${N_ARCH} (${((Date.now() - t0) / 1000).toFixed(1)}초)`);
await sleep(3000);

const port = await new Promise((resolve) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const chrome = spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "hanpit-bench-"))}`, "about:blank"], { stdio: "ignore" });
process.on("exit", () => { try { chrome.kill(); } catch {} });
for (let i = 0; i < 40; i++) { try { await fetch(`http://127.0.0.1:${port}/json/version`); break; } catch { await sleep(250); } }
const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0; const pending = new Map(); const alerts = [];
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); }
  if (m.method === "Runtime.consoleAPICalled") {
    const a = m.params.args.map((x) => x.value ?? x.description ?? "");
    if (a[0] === "ALERT") alerts.push({ at: Date.now(), text: String(a[1]) });
    else if (m.params.type === "error" || process.env.LOG) console.log("  [console]", a.join(" ").slice(0, 200));
  }
};
const send = (method, params = {}) => new Promise((r) => { pending.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
const ev = async (x) => (await send("Runtime.evaluate", { expression: x, returnByValue: true, awaitPromise: true }))?.result?.value;
await send("Runtime.enable"); await send("Page.enable");
if (process.env.BLOCK_FN) { await send("Network.enable"); await send("Network.setBlockedURLs", { urls: ["*:5001/*"] }); console.log("(서버 호출 막음 — 브라우저 삭제로 대신하는지)"); }
await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await send("Page.addScriptToEvaluateOnNewDocument", { source: `window.confirm=()=>true;window.alert=(m)=>console.log("ALERT",String(m));window.prompt=()=>${JSON.stringify(TID)};` });
const waitFor = async (label, fn, ms = 30000) => { const s = Date.now(); for (;;) { try { if (await fn()) return; } catch {} if (Date.now() - s > ms) throw new Error("시간 초과: " + label); await sleep(200); } };
await send("Page.navigate", { url: `${BASE}/login.html?emu=1&emuLogin=${encodeURIComponent(sysEmail)}` });
await waitFor("로그인", () => ev("location.pathname==='/hub.html'"));
await sleep(1500);
await waitFor("관리 버튼", () => ev(`!!document.querySelector("#adminBtn:not(.hidden)")`));
await ev(`document.getElementById("adminBtn").click()`);
await waitFor("관리 창", () => ev(`document.getElementById("adminModal").classList.contains("show")`));
await ev(`(()=>{const s=document.getElementById("adminEventSelect");s.value=${JSON.stringify(TID)};s.dispatchEvent(new Event("change",{bubbles:true}))})()`);
await waitFor("대회 ID 채워짐", () => ev(`document.getElementById("adminTournamentId").value===${JSON.stringify(TID)}`));
const start = Date.now();
await ev(`document.getElementById("deleteTournamentBtn").click()`);
await waitFor("삭제 완료 알림", () => alerts.some((a) => /삭제|실패|중단/.test(a.text)), 600000);
const done = alerts.find((a) => /삭제|실패|중단/.test(a.text));
console.log(`삭제 버튼 → 완료 알림: ${((done.at - start) / 1000).toFixed(1)}초 · "${done.text.slice(0, 80)}"`);

await sleep(8000); // 서버 트리거가 뒤늦게 쓰는 것까지 기다린다
async function count(path, filterTid) {
  let n = 0, pt = "";
  for (;;) {
    const r = await (await fetch(`${FS}/${path}?pageSize=300${pt ? "&pageToken=" + pt : ""}`, { headers: { Authorization: "Bearer owner" } })).json();
    for (const d of r.documents || []) if (!filterTid || d.fields?.tournamentId?.stringValue === TID || d.name.split("/").pop().startsWith(TID + "__")) n++;
    if (!r.nextPageToken) return n;
    pt = r.nextPageToken;
  }
}
const left = {};
for (const sub of ["events", "global_seats", "global_seats_archive", "global_waiting", "global_waiting_meta", "dealer_pay_profiles", "ops_audit", "ops_private"]) left[sub] = await count(`tournaments/${TID}/${sub}`);
left.dealer_attendance = await count("dealer_attendance", true);
left.dealer_attendance_logs = await count("dealer_attendance_logs", true);
left.layout_events = await count("layout_events", true);
left.tournamentDoc = (await fetch(`${FS}/tournaments/${TID}`, { headers: { Authorization: "Bearer owner" } })).status === 200 ? 1 : 0;
console.log("삭제 후 남은 것:", JSON.stringify(Object.fromEntries(Object.entries(left).filter(([, v]) => v))));
chrome.kill();
process.exit(0);
