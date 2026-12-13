import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { root } from "./paths.mjs";

/** HTML 이 불러오는 JS·CSS 태그 (?v= 버전 쿼리는 무시) */
export const SCRIPT_MODULE_RE = /<script\s+type="module"\s+src="\.\/(js\/[^"?]+\.js)(?:\?[^"]*)?"\s*><\/script>/g;
export const SCRIPT_CLASSIC_RE = /<script\s+src="\.\/(js\/[^"?]+\.js)(?:\?[^"]*)?"\s*><\/script>/g;
export const STYLE_RE = /<link\s+rel="stylesheet"\s+href="\.\/(css\/[^"?]+\.css)(?:\?[^"]*)?"\s*\/?>/g;

/** 루트의 *.html 과, 그 안에서 쓰는 JS 진입점 · 클래식 스크립트 · CSS 목록 */
export function readHtmlEntries() {
  const htmlFiles = readdirSync(root).filter((n) => n.endsWith(".html"));
  const htmlSources = Object.fromEntries(htmlFiles.map((n) => [n, readFileSync(join(root, n), "utf8")]));
  const collect = (re) => {
    const set = new Set();
    for (const html of Object.values(htmlSources)) for (const m of html.matchAll(re)) set.add(m[1]);
    return [...set];
  };
  return {
    htmlSources,
    jsEntries: collect(SCRIPT_MODULE_RE),
    classicScripts: collect(SCRIPT_CLASSIC_RE),
    cssEntries: collect(STYLE_RE)
  };
}
