#!/usr/bin/env node
/**
 * 버튼 전체 점검 — 페이지에 보이는 버튼(체크칸·링크 포함)을 하나씩 실제로 눌러 보고
 * 예외·console.error·실패 알림창·반응 없음을 찾는다. 열린 창 안의 버튼까지(2단계) 누른다.
 *
 * - 누를 때마다 샘플 데이터를 다시 넣고 다시 로그인한 뒤 페이지를 새로 연다(앞 버튼이 지운 데이터 영향 없음).
 * - 확인창은 모두 "예", 입력창(prompt)은 "테스트" — 에뮬레이터 전용이라 지우기·퇴근 같은 버튼도 실제로 누른다.
 * - 같은 모양 버튼(줄마다 반복되는 비우기·삭제 등)은 앞의 2개만 누른다. 대기 줄·Seat 칸도 누른다.
 * - 버튼을 눌러 새로 나타난 버튼은 3단계까지 따라 들어간다(앞 단계를 다시 눌러 그 상태를 만든 뒤 누름).
 * (에뮬레이터 + emu:serve 가 켜져 있어야 함)
 *
 * 사용: node scripts/emulator/buttons.mjs [대상...]
 *   대상: admin-gl admin-index admin-hub admin-payroll dealer-index dealer-gl dealer-hub sys-hub sys-index login
 *         admin-gl-mobile dealer-index-mobile   (없으면 전부)
 *   결과: 콘솔 + /tmp 아래 JSON (경로 출력)
 */
import { createServer } from "node:net";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const BASE = "http://localhost:5050";
const TID = "test-tournament";
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const sysEmail = (readFileSync(join(here, "../../js/app_config.js"), "utf8").match(/ADMIN_EMAILS\s*=\s*\[\s*"([^"]+)"/) || [])[1];
const ADMIN = "admin@hanpit.test";
const DEALER = "dealer07@hanpit.test"; // 시드에서 대기 중

const TARGETS = {
  "admin-gl": { email: ADMIN, path: `/global-layout.html?tournamentId=${TID}` },
  "admin-index": { email: ADMIN, path: `/index.html?tournamentId=${TID}` },
  "admin-hub": { email: ADMIN, path: "/hub.html" },
  "admin-payroll": { email: ADMIN, path: `/payroll.html?tournamentId=${TID}` },
  "dealer-index": { email: DEALER, path: `/index.html?tournamentId=${TID}` },
  "dealer-gl": { email: DEALER, path: `/global-layout.html?tournamentId=${TID}` },
  "dealer-hub": { email: DEALER, path: "/hub.html" },
  "sys-hub": { email: sysEmail, path: "/hub.html" },
  "sys-index": { email: sysEmail, path: `/index.html?tournamentId=${TID}` },
  "login": { email: "", path: "/login.html" },
  "admin-gl-mobile": { email: ADMIN, path: `/global-layout.html?tournamentId=${TID}`, mobile: true },
  "dealer-index-mobile": { email: DEALER, path: `/index.html?tournamentId=${TID}`, mobile: true }
};
const picked = process.argv.slice(2).filter((a) => TARGETS[a]);
const runList = picked.length ? picked : Object.keys(TARGETS);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PORT = await new Promise((resolve) => {
  const srv = createServer();
  srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
});
const chrome = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "hanpit-buttons-"))}`, "about:blank"], { stdio: "ignore" });
process.on("exit", () => { try { chrome.kill(); } catch {} });
process.on("uncaughtException", (err) => { console.error(err); process.exit(1); });
process.on("unhandledRejection", (err) => { console.error(err); process.exit(1); });
for (let i = 0; i < 40; i++) {
  try { await fetch(`http://127.0.0.1:${PORT}/json/version`); break; } catch { await sleep(250); }
}
const target = await (await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: "PUT" })).json();
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0;
const pending = new Map();
let events = []; // 이번 클릭 동안 생긴 일
let requests = 0;
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); }
  if (m.method === "Network.requestWillBeSent") requests++;
  if (m.method === "Runtime.exceptionThrown") {
    const d = m.params.exceptionDetails;
    events.push({ kind: "예외", text: String(d.exception?.description || d.text).split("\n").slice(0, 2).join(" ").slice(0, 240) });
  }
  if (m.method === "Runtime.consoleAPICalled") {
    const args = m.params.args.map((a) => a.value ?? a.description ?? "");
    if (args[0] === "ALERT") events.push({ kind: "알림", text: String(args[1] || "").slice(0, 200) });
    else if (args[0] === "PROMPT") events.push({ kind: "입력창", text: String(args[1] || "").slice(0, 120) });
    else if (m.params.type === "error") events.push({ kind: "console.error", text: args.join(" ").slice(0, 240) });
  }
};
// 브라우저가 답하지 않으면(멈춘 페이지·끝나지 않는 await) 크롤러 전체가 영원히 멈췄다 — 20초 뒤 빈 결과로 넘어간다
let cdpTimeouts = 0;
const send = (method, params = {}) =>
  new Promise((r) => {
    const myId = ++id;
    const t = setTimeout(() => {
      pending.delete(myId);
      cdpTimeouts++;
      events.push({ kind: "응답 없음", text: `브라우저가 20초간 답하지 않음 (${method})` });
      r(undefined);
    }, 20000);
    pending.set(myId, (v) => { clearTimeout(t); r(v); });
    ws.send(JSON.stringify({ id: myId, method, params }));
  });
const evaluate = async (expr) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }))?.result?.value;
await send("Runtime.enable");
await send("Page.enable");
await send("Network.enable");
await send("Browser.setDownloadBehavior", { behavior: "deny" });
await send("Page.addScriptToEvaluateOnNewDocument", {
  source: `window.confirm=()=>true;window.alert=(m)=>console.log("ALERT",String(m));window.prompt=(m,d)=>{console.log("PROMPT",String(m));return d||"테스트"};window.open=()=>null;
  window.__mut=0;new MutationObserver((l)=>{window.__mut+=l.length}).observe(document,{subtree:true,childList:true,attributes:true,characterData:true});`
});

async function waitFor(fn, ms = 15000) {
  const t0 = Date.now();
  for (;;) {
    let ok = false;
    try { ok = await fn(); } catch { ok = false; }
    if (ok) return true;
    if (Date.now() - t0 > ms) return false;
    await sleep(250);
  }
}

async function setViewport(mobile) {
  await send("Emulation.setDeviceMetricsOverride", mobile
    ? { width: 390, height: 844, deviceScaleFactor: 2, mobile: true }
    : { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Emulation.setTouchEmulationEnabled", { enabled: !!mobile });
}

/** 데이터 다시 넣기 → 로그인 → 페이지 열기 */
async function fresh(t) {
  // 에뮬레이터가 오래 돌면 가끔 500 을 낸다 — 몇 번 다시 해 본다
  for (let i = 0; ; i++) {
    try { execFileSync(process.execPath, [join(here, "seed.mjs")], { stdio: "ignore" }); break; } catch (err) {
      if (i >= 4) throw new Error("샘플 데이터 넣기 실패(에뮬레이터 다시 켜기 필요)");
      await sleep(3000);
    }
  }
  await send("Storage.clearDataForOrigin", { origin: BASE, storageTypes: "all" });
  if (t.email) {
    await send("Page.navigate", { url: `${BASE}/login.html?emu=1&emuLogin=${encodeURIComponent(t.email)}` });
    const ok = await waitFor(() => evaluate("location.pathname==='/hub.html'"), 20000);
    if (!ok) throw new Error("로그인 실패 · " + (await evaluate("location.href")));
    await sleep(600);
  }
  await send("Page.navigate", { url: `${BASE}${t.path}` });
  await waitFor(() => evaluate("document.readyState==='complete'"), 15000);
  await sleep(3000); // 실시간 데이터가 들어올 시간
}

/** 지금 보이는 누를 수 있는 것들 — {key, sel, idx, shape, text} */
const LIST_JS = `(()=>{
  const vis=(el)=>{if(el.disabled)return false;if(el.closest('[hidden],[aria-hidden="true"]:not(body)'))return false;const r=el.getBoundingClientRect();if(r.width<2||r.height<2)return false;const cs=getComputedStyle(el);return cs.visibility!=="hidden"&&cs.display!=="none"&&cs.pointerEvents!=="none"&&+cs.opacity>0.05};
  const els=[...document.querySelectorAll('button,[role="button"],input[type="checkbox"],input[type="radio"],a[href],[data-wid],.seat-box[data-seat-id],.map-seat[data-seat-id]')].filter(vis);
  const out=[];const seen=new Map();
  for(const el of els){
    if(el.tagName==="A"){const h=el.getAttribute("href")||"";if(/^(https?:|mailto:|tel:)/.test(h)&&!h.startsWith(location.origin))continue;}
    let sel;
    if(el.id)sel="#"+CSS.escape(el.id);
    else{const ds=[...el.attributes].filter(a=>a.name.startsWith("data-")&&a.value.length<60).map(a=>"["+a.name+'="'+CSS.escape(a.value)+'"]');sel=el.tagName.toLowerCase()+(el.getAttribute("type")?'[type="'+el.getAttribute("type")+'"]':"")+ds.join("")+(el.getAttribute("role")?'[role="'+el.getAttribute("role")+'"]':"");}
    const all=[...document.querySelectorAll(sel)].filter(vis);const idx=all.indexOf(el);
    const text=(el.innerText||el.value||el.getAttribute("aria-label")||el.title||"").trim().replace(/\\s+/g," ").slice(0,30);
    const shape=el.tagName+"|"+[...el.attributes].filter(a=>a.name.startsWith("data-")).map(a=>a.name).sort().join(",")+"|"+(el.id?el.id:text.replace(/[0-9]+/g,"#"));
    const n=(seen.get(shape)||0)+1;seen.set(shape,n);
    out.push({key:sel+"@"+idx,sel,idx,shape,n,text});
  }
  return out;})()`;

async function clickByKey(b) {
  return evaluate(`(()=>{const vis=(el)=>{if(el.disabled)return false;if(el.closest('[hidden],[aria-hidden="true"]:not(body)'))return false;const r=el.getBoundingClientRect();if(r.width<2||r.height<2)return false;const cs=getComputedStyle(el);return cs.visibility!=="hidden"&&cs.display!=="none"&&cs.pointerEvents!=="none"&&+cs.opacity>0.05};
    const all=[...document.querySelectorAll(${JSON.stringify(b.sel)})].filter(vis);const el=all[${b.idx}];if(!el)return false;el.scrollIntoView({block:"center"});window.__mut=0;el.click();return true;})()`);
}

async function observe(beforeUrl) {
  const t0 = requests;
  await sleep(1500);
  const url = await evaluate("location.href");
  const mut = await evaluate("window.__mut||0");
  return { navigated: url !== beforeUrl ? url : "", mut, net: requests - t0 };
}

const results = [];
function judge(rec) {
  const bad = rec.events.filter((e) => e.kind === "예외" || e.kind === "console.error" || (e.kind === "알림" && /실패|권한|오류|못|문제|에러|error/i.test(e.text)));
  rec.status = bad.length ? "✗" : !rec.navigated && rec.mut === 0 && rec.net === 0 && !rec.events.length ? "?" : "✓";
  return rec;
}
function print(rec) {
  const path = rec.label || rec.text || rec.key;
  const extra = rec.status === "✗" ? " — " + rec.events.map((e) => `${e.kind}: ${e.text}`).join(" / ")
    : rec.status === "?" ? " — 반응 없음(화면 변화·요청·알림 없음)" : rec.navigated ? ` → ${rec.navigated.replace(BASE, "")}` : rec.events.length ? ` (${rec.events.map((e) => `${e.kind}: ${e.text.slice(0, 40)}`).join(" / ")})` : "";
  console.log(`  ${rec.status} [${rec.target}] ${path}  ‹${rec.key}›${extra}`);
}

const PER_SHAPE = 2;
const MAX_DEPTH = 3;
const CHILD_CAP = 25;
const TARGET_CAP = 160;

/** 경로(앞 단계 버튼들)를 다시 눌러 그 상태를 만든다 */
async function replay(t, path) {
  await fresh(t);
  for (const p of path) {
    if (!(await clickByKey(p))) return false;
    await sleep(1300);
  }
  return true;
}

for (const name of runList) {
  const t = TARGETS[name];
  await setViewport(t.mobile);
  console.log(`\n== ${name} (${t.path}${t.mobile ? ", 휴대폰" : ""})`);
  events = [];
  await fresh(t);
  const loadEvents = events.filter((e) => e.kind !== "알림");
  if (loadEvents.length) console.log("  ! 페이지 열 때: " + loadEvents.map((e) => `${e.kind}: ${e.text}`).join(" / "));
  const top = (await evaluate(LIST_JS)).filter((b) => b.n <= PER_SHAPE);
  console.log(`  1단계 버튼 ${top.length}개`);
  const queue = top.map((b) => ({ path: [], b }));
  let clicks = 0;
  while (queue.length && clicks < TARGET_CAP) {
    const { path, b } = queue.shift();
    clicks++;
    const label = [...path, b].map((x) => x.text || x.key).join(" → ");
    try {
      if (!(await replay(t, path))) {
        const r = { target: name, label, key: b.key, events: [{ kind: "못 찾음", text: "앞 단계를 다시 눌렀을 때 화면이 달라짐" }], status: "~" };
        print(r); results.push(r); continue;
      }
      const url = await evaluate("location.href");
      const before = new Set((await evaluate(LIST_JS)).map((x) => x.key));
      events = [];
      if (!(await clickByKey(b))) {
        const r = { target: name, label, key: b.key, events: [{ kind: "못 찾음", text: "다시 열었을 때 안 보임" }], status: "~" };
        print(r); results.push(r); continue;
      }
      const o = await observe(url);
      const rec = judge({ target: name, label, key: b.key, events: [...events], ...o });
      print(rec);
      results.push(rec);
      if (o.navigated || path.length + 1 >= MAX_DEPTH) continue;
      const kids = (await evaluate(LIST_JS)).filter((x) => !before.has(x.key) && x.n <= PER_SHAPE).slice(0, CHILD_CAP);
      // 자식은 바로 다음에 (깊이 우선) — 같은 창 안의 버튼을 이어서 본다
      queue.unshift(...kids.map((k) => ({ path: [...path, b], b: k })));
    } catch (err) {
      const r = { target: name, label, key: b.key, events: [{ kind: "점검 오류", text: String(err.message || err) }], status: "!" };
      print(r);
      results.push(r);
    }
  }
  if (queue.length) console.log(`  (한도 ${TARGET_CAP}번에 닿아 ${queue.length}개는 못 누름)`);
}
const outPath = join(mkdtempSync(join(tmpdir(), "hanpit-buttons-report-")), "report.json");
writeFileSync(outPath, JSON.stringify(results, null, 2));
const count = (s) => results.filter((r) => r.status === s).length;
console.log(`\n버튼 점검: ${results.length}개 · 정상 ${count("✓")} · 문제 ${count("✗")} · 반응 없음 ${count("?")} · 다시 못 찾음 ${count("~")} · 점검 오류 ${count("!")}`);
console.log("결과: " + outPath);
chrome.kill();
process.exit(0);
