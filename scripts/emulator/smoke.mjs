#!/usr/bin/env node
/**
 * 로컬 테스트 환경 화면 점검 — 테스트 계정으로 로그인해 주요 화면을 열고
 * 오류·스크린샷을 남긴다. (에뮬레이터 + emu:serve 가 켜져 있어야 함)
 *
 * 사용: node scripts/emulator/smoke.mjs [admin|dealer] [출력폴더]
 * 필요: Google Chrome
 */
import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const who = process.argv[2] === "dealer" ? "dealer" : "admin";
const outDir = process.argv[3] || join(tmpdir(), "hanpit-smoke");
mkdirSync(outDir, { recursive: true });
const EMAIL = who === "admin" ? "admin@hanpit.test" : "dealer07@hanpit.test";
const BASE = "http://localhost:5050";
const TID = "test-tournament";
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
// 빈 포트를 받아 쓴다 (예전 크롬이 남아 있어도 엉뚱한 크롬에 붙지 않게)
const PORT = await new Promise((resolve) => {
  const srv = createServer();
  srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});
const W = Number(process.env.W || 1280);
const H = Number(process.env.H || 860);
const MOBILE = process.env.MOBILE === "1";

const chrome = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "hanpit-chrome-"))}`, "about:blank"], { stdio: "ignore" });
// 중간에 실패해 끝나도 띄운 크롬은 반드시 닫는다
process.on("exit", () => { try { chrome.kill(); } catch {} });
process.on("uncaughtException", (err) => { console.error(err); process.exit(1); });
process.on("unhandledRejection", (err) => { console.error(err); process.exit(1); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 40; i++) {
  try { await fetch(`http://127.0.0.1:${PORT}/json/version`); break; } catch { await sleep(250); }
}
const target = await (await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: "PUT" })).json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0;
const pending = new Map();
const errors = [];
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); }
  if (m.method === "Runtime.exceptionThrown") errors.push("예외: " + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text).split("\n")[0]);
  if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") errors.push("console.error: " + m.params.args.map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 200));
};
const send = (method, params = {}) => new Promise((r) => { pending.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
const evaluate = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }))?.result?.value;
await send("Runtime.enable");
await send("Page.enable");
await send("Emulation.setDeviceMetricsOverride", { width: W, height: H, deviceScaleFactor: 1, mobile: MOBILE });
// 화면 밀림 점수(CLS) 수집 — 0.1 미만이면 "좋음", 0.25 이상이면 "나쁨" (Google 기준)
await send("Page.addScriptToEvaluateOnNewDocument", {
  source: `window.__cls=0;window.__shifts=[];try{new PerformanceObserver(l=>{for(const e of l.getEntries()){if(e.hadRecentInput)continue;window.__cls+=e.value;window.__shifts.push({v:+e.value.toFixed(4),t:Math.round(e.startTime),n:(e.sources||[]).slice(0,4).map(s=>(s.node&&(s.node.id||String(s.node.className||s.node.nodeName).slice(0,30)))+" "+[s.previousRect.y,s.previousRect.height,s.previousRect.x,s.previousRect.width].map(Math.round).join("/")+"→"+[s.currentRect.y,s.currentRect.height,s.currentRect.x,s.currentRect.width].map(Math.round).join("/")).join(" | ")})}}).observe({type:"layout-shift",buffered:true})}catch(e){}`
});

async function shot(name) {
  const s = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(outDir, `${who}-${name}.png`), Buffer.from(s.data, "base64"));
}
async function visit(name, path, waitMs = 5000) {
  const before = errors.length;
  await send("Page.navigate", { url: BASE + path });
  await sleep(waitMs);
  await shot(name);
  const where = await evaluate("location.pathname");
  const cls = await evaluate("Math.round((window.__cls||0)*1000)/1000");
  const shifts = await evaluate("JSON.stringify((window.__shifts||[]).filter(s=>s.v>=0.005))");
  const grade = cls < 0.1 ? "좋음" : cls < 0.25 ? "보통" : "나쁨";
  console.log(`== ${name}: ${where}${errors.length > before ? "" : " · 오류 0"} · 화면 밀림 ${cls} (${grade})`);
  if (process.env.SHIFTS === "1" && shifts !== "[]") console.log("   밀림:", shifts);
  errors.slice(before).forEach((e) => console.log("   " + e));
}

await visit("login", `/login.html?emu=1&emuLogin=${encodeURIComponent(EMAIL)}`, 6000);
await visit("hub", "/hub.html");
await visit("index", `/index.html?tournamentId=${TID}`, 6000);
await visit("global-layout", `/global-layout.html?tournamentId=${TID}`, 6000);
if (who === "admin") await visit("payroll", `/payroll.html?tournamentId=${TID}`);
// 두 번째 방문 — 기기에 저장된 정보로 바로 그려지는지(밀림 없는지) 확인
await visit("hub-2", "/hub.html");
await visit("index-2", `/index.html?tournamentId=${TID}`, 6000);
await visit("global-layout-2", `/global-layout.html?tournamentId=${TID}`, 6000);
console.log(`스크린샷: ${outDir}`);
ws.close();
chrome.kill();
