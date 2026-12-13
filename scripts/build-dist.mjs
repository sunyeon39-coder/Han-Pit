#!/usr/bin/env node
/**
 * Hosting 배포용 dist/ 빌드.
 *
 * 왜: 원본은 ES 모듈 200여 개를 브라우저가 import 따라가며 하나씩 받는 구조라
 *     (허브 기준 131개 · import 깊이 14단계) 모바일에서 로딩이 길었다.
 *
 * 하는 일:
 *  1. 페이지 진입 JS(js/*.js)를 esbuild 로 번들 + 공통 코드 청크 분리 → dist/assets/
 *  2. 페이지 CSS 의 로컬 @import 를 합쳐 한 파일로 → dist/assets/
 *  3. 파일명에 내용 해시를 붙여 1년 캐시(immutable) 가능하게
 *  4. HTML 의 <script>/<link> 를 해시 파일로 바꾸고, 첫 화면에 필요한 청크를 modulepreload
 *  5. 원본 js/ css/ 도 그대로 복사 — 배포 직전에 열려 있던 구버전 탭이 깨지지 않게 (no-cache 유지)
 *
 * 원본 소스는 건드리지 않는다. 로컬 확인: node scripts/build-dist.mjs && npx serve dist
 */
import { build } from "esbuild";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const assetsDir = join(dist, "assets");

rmSync(dist, { recursive: true, force: true });
mkdirSync(assetsDir, { recursive: true });

const htmlFiles = readdirSync(root).filter((n) => n.endsWith(".html"));
const htmlSources = Object.fromEntries(htmlFiles.map((n) => [n, readFileSync(join(root, n), "utf8")]));

const SCRIPT_MODULE_RE = /<script\s+type="module"\s+src="\.\/(js\/[^"?]+\.js)(?:\?[^"]*)?"\s*><\/script>/g;
const SCRIPT_CLASSIC_RE = /<script\s+src="\.\/(js\/[^"?]+\.js)(?:\?[^"]*)?"\s*><\/script>/g;
const STYLE_RE = /<link\s+rel="stylesheet"\s+href="\.\/(css\/[^"?]+\.css)(?:\?[^"]*)?"\s*\/?>/g;

const collect = (re) => {
  const set = new Set();
  for (const html of Object.values(htmlSources)) for (const m of html.matchAll(re)) set.add(m[1]);
  return [...set];
};
const jsEntries = collect(SCRIPT_MODULE_RE);
const classicScripts = collect(SCRIPT_CLASSIC_RE);
const cssEntries = collect(STYLE_RE);

// gstatic Firebase SDK(https://www.gstatic.com/firebasejs/<ver>/firebase-<mod>.js) → npm firebase 같은 버전으로 묶는다.
// 쓰는 함수만 남아(tree-shaking) SDK 다운로드가 크게 준다. 버전이 다르면 빌드를 멈춘다.
const FIREBASE_VERSION = JSON.parse(readFileSync(join(root, "node_modules/firebase/package.json"), "utf8")).version;
const firebaseFromNpm = {
  name: "firebase-from-npm",
  setup(b) {
    b.onResolve({ filter: /^https:\/\/www\.gstatic\.com\/firebasejs\// }, async (args) => {
      const m = args.path.match(/firebasejs\/([\d.]+)\/firebase-([a-z-]+)\.js$/);
      if (!m) return { path: args.path, external: true };
      if (m[1] !== FIREBASE_VERSION) {
        return { errors: [{ text: `Firebase 버전 불일치: 코드 ${m[1]} / npm ${FIREBASE_VERSION} — npm i -D firebase@${m[1]}` }] };
      }
      const r = await b.resolve(`firebase/${m[2]}`, { kind: args.kind, resolveDir: root });
      return r.errors.length ? { errors: r.errors } : { path: r.path };
    });
  }
};

// 1. JS 번들 (그 밖의 https:// import — 엑셀 CDN 등 — 은 그대로 둔다)
const jsResult = await build({
  entryPoints: jsEntries.map((p) => join(root, p)),
  bundle: true,
  splitting: true,
  format: "esm",
  target: ["es2020", "safari14"],
  minify: true,
  sourcemap: "linked",
  outdir: assetsDir,
  entryNames: "[name]-[hash]",
  chunkNames: "chunk-[hash]",
  plugins: process.env.HANPIT_CDN_FIREBASE ? [] : [firebaseFromNpm],
  external: ["https://*", "http://*"],
  metafile: true,
  logLevel: "warning",
  legalComments: "none"
});

// 2. CSS 번들 (외부 폰트 @import 는 유지)
const cssResult = await build({
  entryPoints: cssEntries.map((p) => join(root, p)),
  bundle: true,
  minify: true,
  outdir: assetsDir,
  entryNames: "[name]-[hash]",
  external: ["https://*", "http://*", "*.png", "*.jpg", "*.svg", "*.webp", "*.woff2"],
  metafile: true,
  logLevel: "warning"
});

const distRel = (out) => relative(dist, join(root, out)).split("\\").join("/");
const allOutputs = { ...jsResult.metafile.outputs, ...cssResult.metafile.outputs };
// 첫 화면에 정적으로 필요한 청크 전부(전이 포함) — 동적 import 청크는 제외
const staticClosure = (out, seen = new Set()) => {
  for (const i of allOutputs[out]?.imports || []) {
    if (i.kind !== "import-statement" || i.external || seen.has(i.path)) continue;
    seen.add(i.path);
    staticClosure(i.path, seen);
  }
  return seen;
};
const entryMap = {}; // "js/hub.js" → { file: "assets/hub-XXXX.js", imports: [...] }
for (const [out, info] of Object.entries(allOutputs)) {
  if (!info.entryPoint) continue;
  entryMap[info.entryPoint] = { file: distRel(out), imports: [...staticClosure(out)].map(distRel) };
}

// 2-1. CSS 안의 외부 @import(폰트) 는 CSS 를 다 받은 뒤에야 시작돼 글꼴이 늦게 바뀐다 →
//      번들 CSS 에서 빼서 HTML <link> 로 올려 동시에 받게 한다.
const cssExternal = {}; // "assets/x.css" → [url, ...]
for (const out of Object.keys(cssResult.metafile.outputs)) {
  if (!out.endsWith(".css")) continue;
  const abs = join(root, out);
  let css = readFileSync(abs, "utf8");
  const urls = [];
  css = css.replace(/@import\s*(?:url\()?"(https?:\/\/[^"]+)"\)?\s*;/g, (_m, u) => {
    urls.push(u);
    return "";
  });
  if (urls.length) {
    // 파일명 해시는 원래 내용 기준이라 그대로 둬도 된다 (외부 URL 이 바뀌면 원본 CSS 도 바뀜)
    writeFileSync(abs, css);
    cssExternal[distRel(out)] = urls;
  }
}
const FONT_ORIGINS = ["https://cdn.jsdelivr.net", "https://fonts.googleapis.com", "https://fonts.gstatic.com"];

// 3. 클래식 스크립트(i18n.js 등)는 해시 이름으로 복사만
// 번역 사전(i18n-dict.js)도 해시 이름으로 — i18n.js 가 불러오는 경로를 바꿔 1년 캐시
const DICT_SRC = "js/shared/i18n-dict.js";
const DICT_EXPR = '"./js/shared/i18n-dict.js" + (build ? "?v=" + encodeURIComponent(build) : "")';
let dictAsset = "";
if (existsSync(join(root, DICT_SRC))) {
  const d = readFileSync(join(root, DICT_SRC));
  dictAsset = `assets/i18n-dict-${createHash("sha256").update(d).digest("hex").slice(0, 10).toUpperCase()}.js`;
  writeFileSync(join(dist, dictAsset), d);
}
for (const p of classicScripts) {
  let buf = readFileSync(join(root, p));
  if (p === "js/shared/i18n.js" && dictAsset) {
    const src = buf.toString("utf8");
    if (!src.includes(DICT_EXPR)) throw new Error("build-dist: i18n.js 사전 경로 코드가 바뀜 — DICT_EXPR 확인");
    buf = Buffer.from(src.replace(DICT_EXPR, JSON.stringify("./" + dictAsset)));
  }
  const hash = createHash("sha256").update(buf).digest("hex").slice(0, 10).toUpperCase();
  const name = `${basename(p, ".js")}-${hash}.js`;
  writeFileSync(join(assetsDir, name), buf);
  entryMap[p] = { file: `assets/${name}`, imports: [] };
}

const need = (p) => {
  const e = entryMap[p];
  if (!e) throw new Error(`build-dist: ${p} 번들 결과가 없음`);
  return e;
};

// 4. HTML 재작성
for (const [name, src] of Object.entries(htmlSources)) {
  let html = src;
  const preloads = new Set();
  html = html.replace(SCRIPT_MODULE_RE, (_m, p) => {
    const e = need(p);
    e.imports.forEach((i) => preloads.add(i));
    return `<script type="module" src="./${e.file}"></script>`;
  });
  html = html.replace(SCRIPT_CLASSIC_RE, (_m, p) => `<script src="./${need(p).file}"></script>`);
  const seenExternal = new Set();
  html = html.replace(STYLE_RE, (_m, p) => {
    const file = need(p).file;
    const ext = (cssExternal[file] || []).filter((u) => !seenExternal.has(u));
    ext.forEach((u) => seenExternal.add(u));
    const links = ext.map((u) => `<link rel="stylesheet" href="${u.replace(/&/g, "&amp;")}" />`);
    return [...links, `<link rel="stylesheet" href="./${file}" />`].join("\n  ");
  });
  if (seenExternal.size) {
    const pre = FONT_ORIGINS.filter((o) => [...seenExternal].some((u) => u.startsWith(o)) || o === "https://fonts.gstatic.com" && [...seenExternal].some((u) => u.includes("fonts.googleapis.com")))
      .map((o) => `<link rel="preconnect" href="${o}" crossorigin />`).join("\n  ");
    html = html.replace(/(<meta\s+charset="[^"]*"\s*\/?>)/i, `$1\n  ${pre}`);
  }
  // 기존 modulepreload(원본 진입 파일)는 번들 진입 파일 + 첫 화면 청크로 교체
  html = html.replace(/\s*<link\s+rel="modulepreload"\s+href="\.\/js\/[^"]+"[^>]*>/g, "");
  if (preloads.size) {
    const tags = [...preloads].map((f) => `<link rel="modulepreload" href="./${f}" />`).join("\n  ");
    html = html.replace(/<\/head>/i, `  ${tags}\n</head>`);
  }
  writeFileSync(join(dist, name), html);
}

// 5. 나머지 정적 파일 복사 (원본 js/css 는 구버전 탭 호환용)
const COPY = ["js", "css", "icons", "firebase-messaging-sw.js", "manifest.json", "app-version.json"];
for (const p of COPY) {
  if (existsSync(join(root, p))) cpSync(join(root, p), join(dist, p), { recursive: true });
}

const jsKb = Object.entries(jsResult.metafile.outputs)
  .filter(([f]) => f.endsWith(".js"))
  .reduce((s, [, o]) => s + o.bytes, 0);
console.log(
  `build-dist: JS 진입 ${jsEntries.length}개 → assets/ ${Object.keys(jsResult.metafile.outputs).filter((f) => f.endsWith(".js")).length}개 파일 (${Math.round(jsKb / 1024)}KB), CSS ${cssEntries.length}개, HTML ${htmlFiles.length}개`
);
for (const p of jsEntries) console.log(`  ${p} → ${entryMap[p].file} (+ preload ${entryMap[p].imports.length})`);
