// 테스트 전용: 화면 코드가 불러오는 Firebase CDN(https://www.gstatic.com/...) 모듈을 가짜로 바꾼다.
// 순수 함수만 테스트하므로 가짜 함수는 호출되지 않는다. 화면 코드가 CDN 에서 가져오는 이름을
// 전부 모아(js/**/*.js 의 import 문) 빈 함수로 내보낸다 — 새 이름을 써도 테스트가 깨지지 않게.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "js");
const names = new Set();
const walk = (dir) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith(".js")) {
      const src = fs.readFileSync(p, "utf8");
      for (const m of src.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']https:\/\/[^"']+["']/g)) {
        for (const part of m[1].split(",")) {
          const n = part.trim().split(/\s+as\s+/)[0].trim();
          if (/^[A-Za-z_$][\w$]*$/.test(n)) names.add(n);
        }
      }
    }
  }
};
walk(root);
const STUB = `const noop = () => ({});\n${[...names].map((n) => `export const ${n} = noop;`).join("\n")}\nexport default noop;`;

export async function resolve(specifier, context, next) {
  if (specifier.startsWith("https://")) return { url: "data:text/javascript," + encodeURIComponent(STUB), shortCircuit: true };
  return next(specifier, context);
}
