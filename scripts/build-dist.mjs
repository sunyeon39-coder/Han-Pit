#!/usr/bin/env node
/**
 * Hosting 배포용 dist/ 빌드 (firebase deploy 의 predeploy 에서 자동 실행).
 *
 * 왜: 원본은 ES 모듈 200여 개를 브라우저가 import 따라가며 하나씩 받는 구조라
 *     (허브 기준 131개 · import 깊이 14단계) 모바일에서 로딩이 길었다.
 *
 * 순서 (각 단계는 scripts/build/ 의 파일):
 *  1. html-entries     HTML 이 쓰는 JS·CSS 찾기
 *  2. bundle-js        페이지 JS 번들 + 공통 청크, Firebase 는 npm 에서 필요한 것만
 *  3. bundle-css       CSS @import 합치기, 외부 폰트 import 는 따로 빼기
 *  4. classic-scripts  i18n.js·번역 사전을 해시 이름으로
 *  5. rewrite-html     HTML 의 태그를 해시 파일로 + modulepreload·preconnect
 *  6. 나머지 정적 파일 복사 — 원본 js/ css/ 도 복사해 배포 직전 열려 있던 구버전 탭이 깨지지 않게
 *
 * 해시 파일은 /assets/ 에 두고 firebase.json 에서 1년 캐시. 원본 소스는 건드리지 않는다.
 * 로컬 확인: npm run build && npx serve dist
 */
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assetsDir, dist, distRel, root } from "./build/paths.mjs";
import { readHtmlEntries } from "./build/html-entries.mjs";
import { bundleJs } from "./build/bundle-js.mjs";
import { bundleCss, extractExternalCssImports } from "./build/bundle-css.mjs";
import { copyClassicScripts } from "./build/classic-scripts.mjs";
import { rewriteHtml } from "./build/rewrite-html.mjs";

rmSync(dist, { recursive: true, force: true });
mkdirSync(assetsDir, { recursive: true });

// 1
const { htmlSources, jsEntries, classicScripts, cssEntries } = readHtmlEntries();

// 2 · 3
const jsResult = await bundleJs(jsEntries);
const cssResult = await bundleCss(cssEntries);

const allOutputs = { ...jsResult.metafile.outputs, ...cssResult.metafile.outputs };
/** 첫 화면에 정적으로 필요한 청크 전부(전이 포함) — 동적 import 청크는 제외 */
const staticClosure = (out, seen = new Set()) => {
  for (const i of allOutputs[out]?.imports || []) {
    if (i.kind !== "import-statement" || i.external || seen.has(i.path)) continue;
    seen.add(i.path);
    staticClosure(i.path, seen);
  }
  return seen;
};
/** "js/hub.js" → { file: "assets/hub-XXXX.js", imports: [첫 화면 청크...] } */
const entryMap = {};
for (const [out, info] of Object.entries(allOutputs)) {
  if (!info.entryPoint) continue;
  entryMap[info.entryPoint] = { file: distRel(out), imports: [...staticClosure(out)].map(distRel) };
}
const cssExternal = extractExternalCssImports(cssResult.metafile);

// 4
Object.assign(entryMap, copyClassicScripts(classicScripts));

// 5
for (const [name, src] of Object.entries(htmlSources)) {
  writeFileSync(join(dist, name), rewriteHtml(src, entryMap, cssExternal));
}

// 6
const COPY = ["js", "css", "icons", "firebase-messaging-sw.js", "manifest.json", "app-version.json"];
for (const p of COPY) {
  if (existsSync(join(root, p))) cpSync(join(root, p), join(dist, p), { recursive: true });
}

const jsOutputs = Object.entries(jsResult.metafile.outputs).filter(([f]) => f.endsWith(".js"));
const jsKb = Math.round(jsOutputs.reduce((s, [, o]) => s + o.bytes, 0) / 1024);
console.log(
  `build-dist: JS 진입 ${jsEntries.length}개 → assets/ ${jsOutputs.length}개 파일 (${jsKb}KB), CSS ${cssEntries.length}개, HTML ${Object.keys(htmlSources).length}개`
);
for (const p of jsEntries) console.log(`  ${p} → ${entryMap[p].file} (+ preload ${entryMap[p].imports.length})`);
