#!/usr/bin/env node
/**
 * 여러 화면 동시 점검 — 관리자 A·B(통합 배치도) + 딜러 휴대폰(index)을 동시에 띄워 놓고
 * 동시에 배정·비우기·BLOCK 등을 해 본 뒤, 매 시나리오마다 DB 가 서로 맞는지 확인한다.
 *   - 같은 사람이 Seat 와 대기에 동시에 있음 / 두 Seat 에 앉음 / 대기 줄 두 개
 *   - 출석 상태와 실제 위치가 다름 (퇴근인데 남아 있음, 대기인데 어디에도 없음 등)
 * 각 시나리오 전에 샘플 데이터를 다시 넣고 세 화면을 새로 연다.
 * (에뮬레이터 + emu:serve 가 켜져 있어야 함)
 *
 * 사용: node scripts/emulator/multi-admin.mjs [시나리오 번호...]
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
const CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const sysEmail = (readFileSync(join(here, "../../js/app_config.js"), "utf8").match(/ADMIN_EMAILS\s*=\s*\[\s*"([^"]+)"/) || [])[1];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.on("uncaughtException", (err) => { console.error(err); process.exit(1); });
process.on("unhandledRejection", (err) => { console.error(err); process.exit(1); });
// 시나리오 하나가 3분을 넘기면 멈춘 것으로 보고 끝낸다
let scenarioDeadline = 0;
setInterval(() => { if (scenarioDeadline && Date.now() > scenarioDeadline) { console.log("✗ 시나리오 시간 초과(3분) — 멈춤"); process.exit(1); } }, 5000).unref();

// ---------- DB ----------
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
async function listPath(path) {
  const r = await fetch(`${FS}/${path}?pageSize=300`, { headers: { Authorization: "Bearer owner" } });
  const j = await r.json();
  return (j.documents || []).map((d) => ({ _id: d.name.split("/").pop(), ...Object.fromEntries(Object.entries(d.fields || {}).map(([k, v]) => [k, plain(v)])) }));
}
const list = (col) => listPath(`tournaments/${TID}/${col}`);
const isEmpty = (p) => !p || p === "비어있음" || p === "-";

/** DB 불일치 목록 (없으면 []) */
async function invariants() {
  const [seats, wait, attAll] = await Promise.all([list("global_seats"), list("global_waiting"), listPath("dealer_attendance")]);
  const att = attAll.filter((a) => a.tournamentId === TID);
  const out = [];
  const seated = new Map(); // key → [label]
  const keyOf = (uid, name) => (uid ? `uid:${uid}` : `name:${name}`);
  for (const s of seats) {
    if (!isEmpty(s.person)) {
      const k = keyOf(s.personUid, s.person);
      seated.set(k, [...(seated.get(k) || []), s.label]);
    }
  }
  for (const [k, v] of seated) if (v.length > 1) out.push(`두 Seat 에 앉음 ${k} (${v.join(",")})`);
  const incoming = new Map();
  for (const s of seats) if (!isEmpty(s.incomingPerson)) incoming.set(keyOf(s.incomingPersonUid, s.incomingPerson), s.label);
  const wCount = new Map();
  for (const w of wait) {
    const k = keyOf(w.uid, w.name);
    wCount.set(k, (wCount.get(k) || 0) + 1);
    if (seated.has(k)) out.push(`Seat·대기 중복 ${w.name} (Seat ${seated.get(k)} · 대기 source=${w.source || "-"})`);
    if (incoming.has(k)) out.push(`교대 예정·대기 중복 ${w.name} (Seat ${incoming.get(k)} 예정)`);
  }
  for (const [k, n] of wCount) if (n > 1) out.push(`대기 줄 ${n}개 ${k}`);
  for (const a of att) {
    const k = keyOf(a.uid, a.name);
    const where = seated.has(k) ? "seat" : incoming.has(k) ? "incoming" : wCount.has(k) ? "waiting" : "none";
    if (a.status === "checked_out" && where !== "none") out.push(`퇴근인데 ${where} 에 있음 ${a.name || a.nickname}`);
    if (a.status === "waiting" && where === "none") out.push(`출석=대기인데 어디에도 없음 ${a.name || a.nickname}`);
    if ((a.status === "assigned" || a.status === "occupied") && where !== "seat" && where !== "incoming") out.push(`출석=${a.status}인데 Seat 에 없음 ${a.name || a.nickname} (${where})`);
  }
  return out;
}

// ---------- 브라우저 ----------
async function freePort() {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => { const { port } = srv.address(); srv.close(() => resolve(port)); });
  });
}
const chromes = [];
process.on("exit", () => { for (const c of chromes) try { c.kill(); } catch {} });
async function openBrowser(label, { mobile = false } = {}) {
  const port = await freePort();
  const proc = spawn(CHROME, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "hanpit-multi-"))}`, "about:blank"], { stdio: "ignore" });
  chromes.push(proc);
  for (let i = 0; i < 40; i++) {
    try { await fetch(`http://127.0.0.1:${port}/json/version`); break; } catch { await sleep(250); }
  }
  const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0;
  const pending = new Map();
  const b = { label, errors: [] };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); }
    if (m.method === "Runtime.exceptionThrown") b.errors.push("예외: " + String(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text).split("\n")[0]);
    if (m.method === "Runtime.consoleAPICalled") {
      const args = m.params.args.map((a) => a.value ?? a.description ?? "");
      if (process.env.MULTI_LOG) console.log(`    [${label} ${m.params.type}]`, args.join(" ").slice(0, 240));
      if (m.params.type === "error") b.errors.push("console.error: " + args.join(" ").slice(0, 200));
      if (args[0] === "ALERT" && /실패|권한|오류|못|문제/.test(String(args[1]))) b.errors.push("알림: " + String(args[1]).slice(0, 160));
    }
  };
  b.send = (method, params = {}) => new Promise((r, j) => {
    const myId = ++id;
    const t = setTimeout(() => { pending.delete(myId); j(new Error(`${label}: 브라우저 응답 없음 (${method})`)); }, 20000);
    pending.set(myId, (v) => { clearTimeout(t); r(v); });
    ws.send(JSON.stringify({ id: myId, method, params }));
  });
  b.eval = async (expr) => (await b.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }))?.result?.value;
  b.has = (sel) => b.eval(`!!document.querySelector(${JSON.stringify(sel)})`);
  b.click = async (sel) => {
    const ok = await b.eval(`(()=>{const el=document.querySelector(${JSON.stringify(sel)});if(!el)return false;el.click();return true})()`);
    if (!ok) throw new Error(`${label}: 못 찾음 ${sel}`);
  };
  b.widOf = (name) => b.eval(`(()=>{for(const el of document.querySelectorAll(".wait-panel-row[data-wid]")){if(el.textContent.includes(${JSON.stringify(name)}))return el.getAttribute("data-wid")}return ""})()`);
  await b.send("Runtime.enable");
  await b.send("Page.enable");
  await b.send("Emulation.setDeviceMetricsOverride", mobile ? { width: 390, height: 844, deviceScaleFactor: 2, mobile: true } : { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await b.send("Page.addScriptToEvaluateOnNewDocument", { source: `window.confirm=()=>true;window.alert=(m)=>console.log("ALERT",String(m));window.prompt=(m,d)=>d||"";` });
  return b;
}
async function waitFor(label, fn, ms = 15000) {
  const t0 = Date.now();
  for (;;) {
    let ok = false;
    try { ok = await fn(); } catch { ok = false; }
    if (ok) return;
    if (Date.now() - t0 > ms) throw new Error("시간 초과: " + label);
    await sleep(300);
  }
}
async function loginAndOpen(b, email, path) {
  await b.send("Storage.clearDataForOrigin", { origin: BASE, storageTypes: "all" });
  await b.send("Page.navigate", { url: `${BASE}/login.html?emu=1&emuLogin=${encodeURIComponent(email)}` });
  await waitFor(`${b.label} 로그인`, () => b.eval("location.pathname==='/hub.html'"), 25000);
  await sleep(500);
  await b.send("Page.navigate", { url: `${BASE}${path}` });
}

const A = await openBrowser("관리자A");
const B = await openBrowser("관리자B");
const D = await openBrowser("딜러폰", { mobile: true });
const GLP = `/global-layout.html?tournamentId=${TID}`;
let dealerEmail = "dealer08@hanpit.test";

async function freshAll() {
  execFileSync(process.execPath, [join(here, "seed.mjs")], { stdio: "ignore" });
  await Promise.all([
    loginAndOpen(A, "admin@hanpit.test", GLP),
    loginAndOpen(B, sysEmail, GLP),
    loginAndOpen(D, dealerEmail, `/index.html?tournamentId=${TID}`)
  ]);
  await Promise.all([A, B].map((b) => waitFor(`${b.label} 대기 목록`, () => b.has(".wait-panel-row[data-wid]"), 25000)));
  await sleep(2500);
  for (const b of [A, B, D]) b.errors = [];
}
/** 대기자 → Seat 임시 배치 (그 화면에서) */
async function stage(b, name, seatId) {
  const wid = await b.widOf(name);
  if (!wid) throw new Error(`${b.label}: 대기에 ${name} 없음`);
  await b.click(`.wait-panel-row[data-wid="${wid}"]`);
  await sleep(250);
  await b.click(`[data-assign-seat="${seatId}"]`);
  await sleep(250);
}
// 동시에 같은 대상을 건드리면 늦은 쪽이 "이미 처리됨"으로 거절되는 건 정상 — 오류로 세지 않는다
const EXPECTED_LOSER = /waiting_not_found|assignee_checked_out|방금 퇴근|이미 처리|same_person_noop|이미 그 Seat|seat_mutation_busy|0건 확정|1건 실패/;
async function watch(label, ms = 30000) {
  const seen = new Set();
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    for (const x of await invariants()) if (!seen.has(x)) { seen.add(x); console.log(`      ${((Date.now() - t0) / 1000).toFixed(0)}초: ${x}`); }
    await sleep(1500);
  }
  const now = await invariants();
  const errs = [A, B, D].flatMap((b) => b.errors.filter((e) => !EXPECTED_LOSER.test(e)).map((e) => `${b.label} ${e}`));
  const ok = !now.length && !seen.size && !errs.length;
  console.log(`  ${ok ? "✓" : "✗"} ${label}${now.length ? " — 끝까지 남음: " + now.join(" / ") : seen.size ? " — 잠깐 생겼다 사라짐" : ""}${errs.length ? " — 화면 오류: " + [...new Set(errs)].slice(0, 4).join(" / ") : ""}`);
  return ok;
}

const scenarios = {
  1: ["A 교대 추천 전체 → 즉시확인 (B·딜러폰은 열어만 둠)", async () => {
    await A.click("#openRotationSuggestBtn");
    await waitFor("추천", () => A.has(".gl-insight-modal .gl-rot-row"));
    await A.eval(`(()=>{const a=document.querySelector("input[data-rot-all]");if(a&&!a.checked)a.click()})()`);
    await A.click("#glRotApplyBtn");
    await waitFor("즉시확인", () => A.has("#waitConfirmAssignNowBtn"));
    await A.click("#waitConfirmAssignNowBtn");
  }],
  2: ["A·B 가 같은 대기자(딜러08)를 동시에 다른 Seat(7·9)에 즉시확인", async () => {
    await stage(A, "딜러08", "seat_t07");
    await stage(B, "딜러08", "seat_t09");
    await Promise.all([A.click("#waitConfirmAssignNowBtn"), B.click("#waitConfirmAssignNowBtn")]);
  }],
  3: ["A·B 가 다른 대기자(07·09)를 동시에 같은 빈 Seat 7 에 즉시확인", async () => {
    await stage(A, "딜러07", "seat_t07");
    await stage(B, "딜러09", "seat_t07");
    await Promise.all([A.click("#waitConfirmAssignNowBtn"), B.click("#waitConfirmAssignNowBtn")]);
  }],
  4: ["A·B 가 근무 중 Seat 4 에 동시에 다른 사람 즉시확인 (교대)", async () => {
    await stage(A, "딜러07", "seat_t04");
    await stage(B, "딜러08", "seat_t04");
    await Promise.all([A.click("#waitConfirmAssignNowBtn"), B.click("#waitConfirmAssignNowBtn")]);
  }],
  5: ["A 가 Seat 5 비우기 · 같은 순간 B 가 Seat 5 에 딜러08 즉시확인", async () => {
    await stage(B, "딜러08", "seat_t05");
    await Promise.all([A.click(`[data-clear-seat="seat_t05"]`), B.click("#waitConfirmAssignNowBtn")]);
  }],
  6: ["A 가 딜러08 배정 · 같은 순간 B 가 딜러08 BLOCK", async () => {
    await stage(A, "딜러08", "seat_t07");
    const wid = await B.widOf("딜러08");
    await Promise.all([A.click("#waitConfirmAssignNowBtn"), B.click(`input[data-block-wid="${wid}"]`)]);
  }],
  7: ["A 배치확인(예약)으로 딜러08 → Seat 4 교대 예정 · B 는 그 사이 딜러08 을 Seat 7 에 즉시확인", async () => {
    await stage(A, "딜러08", "seat_t04");
    await A.click("#waitConfirmAssignBtn");
    await sleep(1500);
    if (await B.widOf("딜러08")) {
      await stage(B, "딜러08", "seat_t07");
      await B.click("#waitConfirmAssignNowBtn");
    } else console.log("      (B 화면에서 딜러08 이 대기에서 빠짐 — 정상)");
  }],
  8: ["딜러폰(딜러08) 퇴근 · 같은 순간 A 가 딜러08 배정", async () => {
    await waitFor("딜러 퇴근 버튼", () => D.has(`[data-self-action="checked_out"]:not([disabled])`), 20000);
    await stage(A, "딜러08", "seat_t07");
    await Promise.all([D.click(`[data-self-action="checked_out"]`), A.click("#waitConfirmAssignNowBtn")]);
  }],
  9: ["A 가 Seat 1·2·3 연달아 빠르게 비우기 (B 열어 둠)", async () => {
    for (const s of ["seat_t01", "seat_t02", "seat_t03"]) { await A.click(`[data-clear-seat="${s}"]`); await sleep(150); }
  }],
  10: ["A 실행취소 · 같은 순간 B 가 같은 Seat 에 다른 사람 배정", async () => {
    await stage(A, "딜러07", "seat_t07");
    await A.click("#waitConfirmAssignNowBtn");
    await waitFor("A 배정 반영", async () => (await list("global_seats")).some((s) => s.seatId === "seat_t07" && s.person === "딜러07"));
    await sleep(1500);
    await stage(B, "딜러09", "seat_t07");
    await Promise.all([A.click("#globalUndoToolbarBtn"), B.click("#waitConfirmAssignNowBtn")]);
  }],
  11: ["딜러폰(딜러08) 퇴근 → 바로 다시 출근 (관리자 화면 2개 열어 둠) → 근무 전 1줄", async () => {
    await waitFor("딜러 퇴근 버튼", () => D.has(`[data-self-action="checked_out"]:not([disabled])`), 20000);
    await D.click(`[data-self-action="checked_out"]`);
    await waitFor("퇴근 반영", async () => (await listPath("dealer_attendance")).some((a) => a.uid === "test-dealer-08" && a.status === "checked_out"));
    await waitFor("출근 버튼", () => D.has(`[data-self-action="waiting"]:not([disabled])`), 20000);
    await sleep(800);
    await D.click(`[data-self-action="waiting"]`);
    await waitFor("다시 출근 반영", async () => (await listPath("dealer_attendance")).some((a) => a.uid === "test-dealer-08" && a.status === "waiting"));
    await sleep(8000);
    const rows = (await list("global_waiting")).filter((w) => w.uid === "test-dealer-08");
    if (rows.length !== 1) throw new Error(`다시 출근 뒤 대기 줄 ${rows.length}개`);
    await expectPreShift("test-dealer-08");
  }, { dealer: "dealer08@hanpit.test" }],
  12: ["처음 출근(딜러13) · 관리자 화면 2개 열어 둠 → 근무 전에 1줄", async () => {
    await waitFor("출근 버튼", () => D.has(`[data-self-action="waiting"]:not([disabled])`), 20000);
    await D.click(`[data-self-action="waiting"]`);
    await waitFor("대기 줄 생김", async () => (await list("global_waiting")).some((w) => w.uid === "test-dealer-13"), 15000);
    await sleep(8000);
    const rows = (await list("global_waiting")).filter((w) => w.uid === "test-dealer-13");
    if (rows.length !== 1) throw new Error(`출근 뒤 대기 줄 ${rows.length}개`);
    await expectPreShift("test-dealer-13");
  }, { dealer: "dealer13@hanpit.test" }],
  13: ["앉아 있는 딜러(딜러01, Seat 1)가 휴대폰에서 퇴근 (관리자 화면 2개 열어 둠)", async () => {
    await waitFor("딜러 퇴근 버튼", () => D.has(`[data-self-action="checked_out"]:not([disabled])`), 20000);
    await D.click(`[data-self-action="checked_out"]`);
  }, { dealer: "dealer01@hanpit.test" }],
  14: ["앉아 있던 딜러(딜러01) 퇴근 → 다시 출근 → 근무 전", async () => {
    await waitFor("딜러 퇴근 버튼", () => D.has(`[data-self-action="checked_out"]:not([disabled])`), 20000);
    await D.click(`[data-self-action="checked_out"]`);
    await waitFor("Seat 에서 빠짐", async () => !(await list("global_seats")).some((s) => s.personUid === "test-dealer-01"), 20000);
    await waitFor("출근 버튼", () => D.has(`[data-self-action="waiting"]:not([disabled])`), 20000);
    await sleep(800);
    await D.click(`[data-self-action="waiting"]`);
    await expectPreShift("test-dealer-01");
  }, { dealer: "dealer01@hanpit.test" }],
  15: ["관리자 A 가 딜러08 퇴근 처리 → 딜러08 다시 출근 → 근무 전", async () => {
    await patchDoc(`dealer_attendance/${TID}__test-dealer-08`, { status: "checked_out", checkedOutAt: Date.now() });
    await deleteDoc(`tournaments/${TID}/global_waiting/w_test-dealer-08`);
    await waitFor("출근 버튼", () => D.has(`[data-self-action="waiting"]:not([disabled])`), 20000);
    await sleep(800);
    await D.click(`[data-self-action="waiting"]`);
    await expectPreShift("test-dealer-08");
  }],
  16: ["어제 퇴근 안 하고 남은 딜러08(어제 출근·대기 줄) → 오늘 index 열고 출근 → 근무 전", async () => {
    const y = Date.now() - 30 * 60 * 60 * 1000;
    // 대기 줄을 먼저 — 출석만 먼저 어제로 바뀌면 열려 있는 딜러 화면이 "오늘 대기 줄이 있다"고 보고 출석을 오늘로 고친다
    await patchDoc(`tournaments/${TID}/global_waiting/w_test-dealer-08`, { joinedAt: y, addedAt: y, createdAt: y });
    await patchDoc(`dealer_attendance/${TID}__test-dealer-08`, { status: "waiting", checkedInAt: y, statusChangedAt: y, updatedAt: y });
    await D.send("Page.reload");
    await sleep(12000);
    if (process.env.MULTI_PROBE) {
      console.log("      card:", await D.eval(`document.querySelector(".dealer-self-card")?.innerText?.replace(/\\s+/g," ")`));
      console.log("      att:", JSON.stringify((await listPath("dealer_attendance")).find((a) => a.uid === "test-dealer-08")));
      console.log("      wait:", JSON.stringify((await list("global_waiting")).filter((w) => w.uid === "test-dealer-08")));
    }
    await waitFor("출근 버튼", () => D.has(`[data-self-action="waiting"]:not([disabled])`), 30000);
    await sleep(800);
    await D.click(`[data-self-action="waiting"]`);
    await expectPreShift("test-dealer-08");
  }],
  17: ["어제 퇴근 안 한 딜러08, 대기 줄은 없음 · 관리자 화면 열려 있음 → 대기로 안 되살아나고 출근 → 근무 전", async () => {
    const y = Date.now() - 30 * 60 * 60 * 1000;
    await deleteDoc(`tournaments/${TID}/global_waiting/w_test-dealer-08`);
    await patchDoc(`dealer_attendance/${TID}__test-dealer-08`, { status: "waiting", checkedInAt: y, statusChangedAt: y, updatedAt: y });
    await sleep(5000);
    if ((await list("global_waiting")).some((w) => w.uid === "test-dealer-08")) throw new Error("출근 전인데 대기 줄이 되살아남");
    await D.send("Page.reload");
    await waitFor("출근 버튼", () => D.has(`[data-self-action="waiting"]:not([disabled])`), 30000);
    await sleep(800);
    await D.click(`[data-self-action="waiting"]`);
    await expectPreShift("test-dealer-08");
  }],
  18: ["Seat 에 앉아 숨어 있던 근무 전 줄(딜러08) → Seat 에서 나오면 관리자 화면에 다시 보임", async () => {
    const seat = (await list("global_seats")).find((s) => (!s.person || s.person === "비어있음") && !s.incomingPerson);
    const path = `tournaments/${TID}/global_seats/${seat._id}`;
    await patchDoc(path, { person: "딜러08", personUid: "test-dealer-08", personEmail: "dealer08@hanpit.test" });
    await sleep(2000);
    await patchDoc(`tournaments/${TID}/global_waiting/w_test-dealer-08`, { preShift: true, preShiftAt: Date.now() });
    await sleep(2000);
    await patchDoc(path, { person: "비어있음", personUid: "", personEmail: "" });
    await sleep(5000);
    const inA = await A.eval(`(async()=>{document.querySelector("#waitTabPreShiftBtn")?.click();await new Promise(r=>setTimeout(r,800));return [...document.querySelectorAll(".wait-panel-row")].some(el=>el.textContent.includes("딜러08"))})()`);
    if (!inA) throw new Error("Seat 에서 나왔는데 관리자 화면 근무 전 탭에 없음");
  }]
};

async function expectPreShift(uid) {
  await waitFor("근무 전 줄 생김", async () => (await list("global_waiting")).some((w) => w.uid === uid && w.preShift === true), 20000);
  await sleep(8000);
  const rows = (await list("global_waiting")).filter((w) => w.uid === uid);
  if (rows.length !== 1 || rows[0].preShift !== true) throw new Error(`출근 뒤 대기 줄 ${rows.length}개, preShift=${rows.map((r) => r.preShift).join(",")}`);
  const pill = await D.eval(`document.querySelector(".dealer-self-card .dealer-status-pill")?.textContent?.trim()||""`);
  if (pill !== "근무 전") throw new Error(`딜러 화면 상태: "${pill}"`);
  const inA = await A.eval(`(async()=>{document.querySelector("#waitTabPreShiftBtn")?.click();await new Promise(r=>setTimeout(r,800));return [...document.querySelectorAll(".wait-panel-row")].some(el=>el.textContent.includes(${JSON.stringify("딜러" + uid.slice(-2))}))})()`);
  if (!inA) throw new Error("관리자 화면 근무 전 탭에 없음");
}
function toFsValue(v) {
  if (v === null) return { nullValue: null };
  if (typeof v === "number") return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === "boolean") return { booleanValue: v };
  return { stringValue: String(v) };
}
async function patchDoc(path, fields) {
  const mask = Object.keys(fields).map((k) => `updateMask.fieldPaths=${k}`).join("&");
  const r = await fetch(`${FS}/${path}?${mask}`, { method: "PATCH", headers: { Authorization: "Bearer owner", "Content-Type": "application/json" }, body: JSON.stringify({ fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, toFsValue(v)])) }) });
  if (!r.ok) throw new Error(`patch ${path}: ${r.status}`);
}
async function deleteDoc(path) {
  await fetch(`${FS}/${path}`, { method: "DELETE", headers: { Authorization: "Bearer owner" } });
}

const pick = process.argv.slice(2).map(Number).filter((n) => scenarios[n]);
let pass = 0, total = 0;
for (const n of pick.length ? pick : Object.keys(scenarios).map(Number)) {
  const [label, fn, opt] = scenarios[n];
  total++;
  try {
    dealerEmail = opt?.dealer || "dealer08@hanpit.test";
    scenarioDeadline = Date.now() + 180000;
    await freshAll();
    const before = await invariants();
    if (before.length) console.log("      (시작 전부터: " + before.join(" / ") + ")");
    await fn();
    if (await watch(`${n}. ${label}`)) pass++;
  } catch (err) {
    console.log(`  ! ${n}. ${label} — 점검 오류: ${err.message}`);
  }
}
console.log(`\n여러 화면 동시 점검: ${pass}/${total} 통과`);
process.exit(pass === total ? 0 : 1);
