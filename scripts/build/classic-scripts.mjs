import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { assetsDir, contentHash, dist, root } from "./paths.mjs";

/** 번역 사전 — i18n.js 가 이 식으로 경로를 만든다. 코드가 바뀌면 빌드를 멈춰 알린다. */
const DICT_SRC = "js/shared/i18n-dict.js";
const DICT_EXPR = '"./js/shared/i18n-dict.js" + (build ? "?v=" + encodeURIComponent(build) : "")';

/**
 * 번들하지 않는 클래식 <script>(i18n.js 등)를 해시 이름으로 복사한다.
 * 번역 사전도 해시 이름으로 두고 i18n.js 가 그 경로를 불러오게 바꿔 1년 캐시.
 * @returns {Record<string, { file: string, imports: string[] }>}
 */
export function copyClassicScripts(classicScripts) {
  let dictAsset = "";
  if (existsSync(join(root, DICT_SRC))) {
    const d = readFileSync(join(root, DICT_SRC));
    dictAsset = `assets/i18n-dict-${contentHash(d)}.js`;
    writeFileSync(join(dist, dictAsset), d);
  }

  const entries = {};
  for (const p of classicScripts) {
    let buf = readFileSync(join(root, p));
    if (p === "js/shared/i18n.js" && dictAsset) {
      const src = buf.toString("utf8");
      if (!src.includes(DICT_EXPR)) throw new Error("build-dist: i18n.js 사전 경로 코드가 바뀜 — DICT_EXPR 확인");
      buf = Buffer.from(src.replace(DICT_EXPR, JSON.stringify("./" + dictAsset)));
    }
    const name = `${basename(p, ".js")}-${contentHash(buf)}.js`;
    writeFileSync(join(assetsDir, name), buf);
    entries[p] = { file: `assets/${name}`, imports: [] };
  }
  return entries;
}
