import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { assetsDir, root } from "./paths.mjs";

/**
 * gstatic Firebase SDK(https://www.gstatic.com/firebasejs/<ver>/firebase-<mod>.js) → npm firebase 같은 버전으로 묶는다.
 * 쓰는 함수만 남아(tree-shaking) SDK 다운로드가 준다. 버전이 다르면 빌드를 멈춘다.
 */
function firebaseFromNpmPlugin() {
  const version = JSON.parse(readFileSync(join(root, "node_modules/firebase/package.json"), "utf8")).version;
  return {
    name: "firebase-from-npm",
    setup(b) {
      b.onResolve({ filter: /^https:\/\/www\.gstatic\.com\/firebasejs\// }, async (args) => {
        const m = args.path.match(/firebasejs\/([\d.]+)\/firebase-([a-z-]+)\.js$/);
        if (!m) return { path: args.path, external: true };
        if (m[1] !== version) {
          return { errors: [{ text: `Firebase 버전 불일치: 코드 ${m[1]} / npm ${version} — npm i -D firebase@${m[1]}` }] };
        }
        const r = await b.resolve(`firebase/${m[2]}`, { kind: args.kind, resolveDir: root });
        return r.errors.length ? { errors: r.errors } : { path: r.path };
      });
    }
  };
}

/**
 * 페이지 진입 JS 를 번들 + 공통 코드 청크 분리. 파일명에 내용 해시.
 * 그 밖의 https:// import(엑셀 CDN 등)는 그대로 둔다.
 * HANPIT_CDN_FIREBASE=1 이면 Firebase 도 CDN 그대로 (비교·문제 확인용).
 */
export function bundleJs(jsEntries) {
  return build({
    entryPoints: jsEntries.map((p) => join(root, p)),
    bundle: true,
    splitting: true,
    format: "esm",
    target: ["es2020", "safari14"],
    minify: true,
    // external — .map 은 로컬 디버깅용으로만 만들고 JS 에 sourceMappingURL 주석은 넣지 않는다.
    // 배포에선 firebase.json 이 **/*.map 을 빼서(원본 노출 방지), 주석이 있으면 Safari·Chrome
    // 개발자 도구에 "소스 맵 로드 오류"(404)가 청크 수만큼 떴다 (2026-12-31)
    sourcemap: "external",
    // 파일 이름(해시)을 한 번 바꾸는 표시 — sourcemap 방식만 바꾸면 해시가 그대로라, 1년 캐시(immutable)에
    // 남은 예전 청크(주석 있음)를 브라우저가 계속 써서 "소스 맵 로드 오류"가 일부 남았다.
    // 이 값을 바꾸면 모든 JS 청크 이름이 새로 나온다 (2026-12-31)
    banner: { js: "/*hp2*/" },
    outdir: assetsDir,
    entryNames: "[name]-[hash]",
    chunkNames: "chunk-[hash]",
    plugins: process.env.HANPIT_CDN_FIREBASE ? [] : [firebaseFromNpmPlugin()],
    external: ["https://*", "http://*"],
    metafile: true,
    logLevel: "warning",
    legalComments: "none"
  });
}
