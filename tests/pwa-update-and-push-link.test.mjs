// 홈 화면 앱(PWA) — 새 버전 새로고침 반복 막기(scripts/inline-app-update-snippet.mjs) · 알림 링크 주소(firebase-messaging-sw.js)
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { buildInlineAppUpdateSnippet } from "../scripts/inline-app-update-snippet.mjs";

/** 화면 파일은 계속 예전 것(OLD), 버전 번호만 새것(NEW)인 상황으로 스니펫을 돌린다 */
function bootPage({ store, clock, standalone = true, typing = false }) {
  const reloads = [];
  const noop = () => {};
  const window = { navigator: { standalone, userAgent: "iPhone" }, addEventListener: noop };
  const href = "https://hanagency-c2c0e.web.app/index.html?tournamentId=T1";
  vm.runInNewContext(buildInlineAppUpdateSnippet("OLD").replace(/<\/?script[^>]*>/g, ""), {
    window, navigator: window.navigator, URL, Math, JSON, Promise, String, Number, encodeURIComponent,
    Date: { now: () => clock.now },
    document: {
      documentElement: { style: {} }, visibilityState: "visible", addEventListener: noop,
      activeElement: typing ? { tagName: "INPUT", type: "text" } : null,
      querySelector: (s) => (s.startsWith("meta") ? { getAttribute: () => "OLD" } : null)
    },
    location: { href, pathname: "/index.html", hostname: "hanagency-c2c0e.web.app", replace: (u) => reloads.push(u) },
    history: { replaceState: noop }, localStorage: { getItem: () => null, setItem: noop },
    sessionStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } },
    setTimeout: noop, setInterval: noop, requestIdleCallback: noop,
    fetch: async () => ({ ok: true, json: async () => ({ v: "NEW" }) })
  });
  return { reloads, ensure: () => window.hanPitEnsureFreshBuild() };
}

for (const standalone of [true, false]) {
  test(`화면 파일이 아직 예전 것이면 바로 또 새로고침하지 않고, 시간이 지나면 다시 시도한다 (${standalone ? "PWA" : "브라우저"})`, async () => {
    const store = {};
    const clock = { now: 1_000_000 };
    const visit = async () => {
      const p = bootPage({ store, clock, standalone });
      return { ok: await p.ensure(), n: p.reloads.length };
    };
    assert.deepEqual(await visit(), { ok: false, n: 1 }); // 처음엔 새 버전으로
    assert.deepEqual(await visit(), { ok: true, n: 0 }); // 그대로면 막지 않고 하던 일(출근하기) 계속
    clock.now += 31_000;
    assert.deepEqual(await visit(), { ok: false, n: 1 });
    clock.now += 31_000;
    assert.deepEqual(await visit(), { ok: true, n: 0 }); // 두 번째부터는 1분 뒤
  });
}

test("입력 중이라 새로고침을 미루면 출근하기는 그대로 진행된다", async () => {
  const p = bootPage({ store: {}, clock: { now: 1 }, typing: true });
  assert.equal(await p.ensure(), true);
  assert.equal(p.reloads.length, 0);
});

function swResolver(scope) {
  const src = readFileSync(new URL("../firebase-messaging-sw.js", import.meta.url), "utf8");
  const self = { registration: { scope }, addEventListener() {}, location: { href: scope } };
  const ctx = vm.createContext({ self, URL, console, importScripts() {}, clients: {}, firebase: { initializeApp() {}, messaging: () => ({ onBackgroundMessage() {} }) } });
  vm.runInContext(src, ctx);
  return (u) => vm.runInContext(`resolveNotificationTargetUrl(${JSON.stringify(u)})`, ctx);
}

test("알림 링크는 이 앱이 설치된 주소로 연다 (web.app ↔ github.io)", () => {
  const web = swResolver("https://hanagency-c2c0e.web.app/");
  const gh = swResolver("https://sunyeon39-coder.github.io/Han-Pit/");
  const q = "global-layout.html?tournamentId=T1&boxId=B1";
  assert.equal(web(`https://sunyeon39-coder.github.io/Han-Pit/${q}`), `https://hanagency-c2c0e.web.app/${q}`);
  assert.equal(gh(`https://sunyeon39-coder.github.io/Han-Pit/${q}`), `https://sunyeon39-coder.github.io/Han-Pit/${q}`);
  assert.equal(gh(`https://hanagency-c2c0e.web.app/${q}`), `https://sunyeon39-coder.github.io/Han-Pit/${q}`);
  assert.equal(gh(`./${q}`), `https://sunyeon39-coder.github.io/Han-Pit/${q}`);
  assert.equal(web("https://example.com/a.html"), "https://example.com/a.html");
});
