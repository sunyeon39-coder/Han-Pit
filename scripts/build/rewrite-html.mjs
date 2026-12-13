import { SCRIPT_CLASSIC_RE, SCRIPT_MODULE_RE, STYLE_RE } from "./html-entries.mjs";

const FONT_ORIGINS = ["https://cdn.jsdelivr.net", "https://fonts.googleapis.com", "https://fonts.gstatic.com"];

/**
 * HTML 의 <script>/<link> 를 해시 파일로 바꾼다.
 * - 첫 화면에 필요한 청크는 modulepreload 로 한 번에 받게 한다
 * - CSS 에서 뺀 외부 폰트 CSS 는 <link> + preconnect 로 올린다
 * @param {string} src 원본 HTML
 * @param {Record<string, { file: string, imports: string[] }>} entryMap 원본 경로 → 해시 파일
 * @param {Record<string, string[]>} cssExternal 해시 CSS → 외부 @import URL
 */
export function rewriteHtml(src, entryMap, cssExternal) {
  const need = (p) => {
    const e = entryMap[p];
    if (!e) throw new Error(`build-dist: ${p} 번들 결과가 없음`);
    return e;
  };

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
    const urls = [...seenExternal];
    const usesGoogleFonts = urls.some((u) => u.includes("fonts.googleapis.com"));
    const pre = FONT_ORIGINS.filter((o) => urls.some((u) => u.startsWith(o)) || (o === "https://fonts.gstatic.com" && usesGoogleFonts))
      .map((o) => `<link rel="preconnect" href="${o}" crossorigin />`)
      .join("\n  ");
    html = html.replace(/(<meta\s+charset="[^"]*"\s*\/?>)/i, `$1\n  ${pre}`);
  }

  // 기존 modulepreload(원본 진입 파일)는 번들 진입 파일 + 첫 화면 청크로 교체
  html = html.replace(/\s*<link\s+rel="modulepreload"\s+href="\.\/js\/[^"]+"[^>]*>/g, "");
  if (preloads.size) {
    const tags = [...preloads].map((f) => `<link rel="modulepreload" href="./${f}" />`).join("\n  ");
    html = html.replace(/<\/head>/i, `  ${tags}\n</head>`);
  }
  return html;
}
