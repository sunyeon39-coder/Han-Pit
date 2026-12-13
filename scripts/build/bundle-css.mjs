import { build } from "esbuild";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assetsDir, distRel, root } from "./paths.mjs";

/** 페이지 CSS 의 로컬 @import 를 합쳐 한 파일로. 외부(폰트) @import 는 남긴다. */
export function bundleCss(cssEntries) {
  return build({
    entryPoints: cssEntries.map((p) => join(root, p)),
    bundle: true,
    minify: true,
    outdir: assetsDir,
    entryNames: "[name]-[hash]",
    external: ["https://*", "http://*", "*.png", "*.jpg", "*.svg", "*.webp", "*.woff2"],
    metafile: true,
    logLevel: "warning"
  });
}

/**
 * CSS 안의 외부 @import(폰트)는 CSS 를 다 받은 뒤에야 시작돼 글꼴이 늦게 바뀐다 →
 * 번들 CSS 에서 빼고, HTML <link> 로 올릴 수 있게 목록을 돌려준다.
 * 파일명 해시는 원래 내용 기준이라 그대로 둬도 된다 (외부 URL 이 바뀌면 원본 CSS 도 바뀜).
 * @returns {Record<string, string[]>} "assets/x.css" → [url, ...]
 */
export function extractExternalCssImports(cssMetafile) {
  const cssExternal = {};
  for (const out of Object.keys(cssMetafile.outputs)) {
    if (!out.endsWith(".css")) continue;
    const abs = join(root, out);
    const urls = [];
    const css = readFileSync(abs, "utf8").replace(/@import\s*(?:url\()?"(https?:\/\/[^"]+)"\)?\s*;/g, (_m, u) => {
      urls.push(u);
      return "";
    });
    if (urls.length) {
      writeFileSync(abs, css);
      cssExternal[distRel(out)] = urls;
    }
  }
  return cssExternal;
}
