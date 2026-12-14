#!/usr/bin/env node
/**
 * 로컬 테스트용 웹 서버 — dist/(배포와 같은 빌드 결과)를 http://localhost:5050 으로 연다.
 * 첫 주소: http://localhost:5050/login.html?emu=1  (emu=1 이 있어야 에뮬레이터로 연결)
 */
import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

// SRC=1 이면 빌드 전 원본(저장소 루트)을 그대로 연다 — 문제 추적용 (모듈을 직접 불러 상태를 볼 수 있음)
const dist = join(fileURLToPath(new URL(process.env.SRC === "1" ? "../.." : "../../dist", import.meta.url)));
const PORT = Number(process.env.PORT || 5050);
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".map": "application/json",
  ".webmanifest": "application/manifest+json"
};

http
  .createServer(async (req, res) => {
    try {
      let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
      if (p === "/") p = "/login.html";
      const file = normalize(join(dist, p));
      if (!file.startsWith(dist)) throw new Error("bad path");
      const body = await readFile(file);
      // /assets 는 파일 이름에 해시가 붙어 배포 서버(firebase.json)처럼 오래 캐시 — 속도 측정이 현장과 비슷하게
      res.writeHead(200, { "content-type": TYPES[extname(file)] || "application/octet-stream", "cache-control": p.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-store" });
      res.end(body);
    } catch {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("not found");
    }
  })
  .listen(PORT, "127.0.0.1", () => {
    console.log(`로컬 테스트 서버: http://localhost:${PORT}/login.html?emu=1`);
  });
