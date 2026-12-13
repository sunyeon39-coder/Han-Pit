#!/usr/bin/env node
/**
 * 모든 .js 파일에 대해 `node --check` (node_modules 제외).
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function walk(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === "node_modules" || ent.name === ".git" || ent.name === "dist") continue;
      if (ent.name.startsWith(".")) continue;
      walk(p, out);
    } else if (ent.isFile() && ent.name.endsWith(".js")) {
      out.push(p);
    }
  }
}

const files = [];
walk(root, files);
files.sort();

let failed = 0;
// Node 24: package.json 에 "type":"module" 이 없으면 .js 의 ES 모듈 파일은 `node --check file.js` 가
// 문법 오류가 있어도 통과(exit 0)해 버린다(2026-12-12 dealer-finder.js 오류를 놓침). import/export 가 있는
// 파일은 내용을 stdin 으로 넘겨 --input-type=module 로 검사한다.
const ESM_RE = /^\s*(import\s[^(]|import\{|export\s)/m;
for (const f of files) {
  const src = readFileSync(f, "utf8");
  const r = ESM_RE.test(src)
    ? spawnSync(process.execPath, ["--input-type=module", "--check"], { input: src, encoding: "utf8" })
    : spawnSync(process.execPath, ["--check", f], { encoding: "utf8" });
  if (r.status !== 0) {
    console.error("FAIL:", f);
    console.error(String(r.stderr || "").split("\n").slice(0, 6).join("\n"));
    failed = 1;
  }
}

if (!failed) {
  console.log(`OK: ${files.length} JS file(s) passed node --check`);
}
process.exit(failed);
