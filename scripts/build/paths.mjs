import { createHash } from "node:crypto";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

/** 저장소 루트 · 배포 폴더 · 해시 파일 폴더 */
export const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const dist = join(root, "dist");
export const assetsDir = join(dist, "assets");

/** esbuild 출력 경로(루트 기준) → dist 기준 "assets/x.js" */
export const distRel = (out) => relative(dist, join(root, out)).split("\\").join("/");

/** 파일 내용 해시 10자리 (esbuild [hash] 와 같은 길이·대문자) */
export const contentHash = (buf) => createHash("sha256").update(buf).digest("hex").slice(0, 10).toUpperCase();
