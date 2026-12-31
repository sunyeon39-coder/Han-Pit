/**
 * 「QR」 헤더 버튼 — QR 착석 확인 켜기/끄기 + 테이블(Seat)별 QR 인쇄. 관리자 전용.
 *
 * QR 주소: seat-check.html?t={대회}&s={seatId}
 *   근무자가 휴대폰 카메라로 찍으면 한핏이 열려 본인 계정으로 착석을 확인한다 (js/seat-check.js).
 *   seatId 는 Seat 를 다른 카드로 옮겨도 그대로라 다시 인쇄할 필요가 없다. Seat 를 지웠다 새로 만들면 다시 인쇄.
 */
import { GL } from "./state.js";
import { canManageGlobalLayoutOps } from "./ops-access.js";
import { getDisplaySettings, setSeatCheckEnabled, onDisplaySettingsChange } from "./display-settings.js";
import { compareSeatsByCanvasLabel, escapeHtml } from "./utils.js";
import { globalLayoutTournamentMeta } from "./tournament-meta.js";

const QR_LIB_URL = "https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/+esm";
let qrLibPromise = null;
let modalEl = null;
let offSettings = null;

function loadQrLib() {
  if (!qrLibPromise) {
    qrLibPromise = import(QR_LIB_URL).then((m) => m.default || m).catch((err) => {
      qrLibPromise = null;
      throw err;
    });
  }
  return qrLibPromise;
}

export function seatCheckUrl(tid, seatId) {
  const u = new URL("./seat-check.html", location.href);
  u.search = "";
  u.hash = "";
  u.searchParams.set("t", String(tid || "").trim());
  u.searchParams.set("s", String(seatId || "").trim());
  return u.href;
}

function qrSvg(qrcode, text) {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  return qr.createSvgTag({ cellSize: 6, margin: 2, scalable: true });
}

function printableSeats() {
  const seen = new Set();
  return [...(GL.globalSeats || [])]
    .filter((s) => {
      const id = String(s?.seatId || "").trim();
      if (!id || seen.has(id)) return false;
      seen.add(id);
      return true;
    })
    .sort(compareSeatsByCanvasLabel);
}

function seatLabel(s) {
  return String(s?.label ?? s?.no ?? "").trim() || String(s?.seatId || "");
}

async function openPrintWindow(seatIds = null) {
  const tid = String(GL.tournamentId || "").trim();
  if (!tid) return;
  // 팝업 차단을 피하려고 클릭 직후 창부터 연다
  const w = window.open("", "_blank");
  if (!w) {
    alert("팝업이 차단되었습니다. 이 사이트의 팝업을 허용해 주세요.");
    return;
  }
  w.document.write("<p style='font-family:sans-serif;padding:24px'>QR 만드는 중…</p>");
  let qrcode;
  try {
    qrcode = await loadQrLib();
  } catch (err) {
    console.warn("qr lib load:", err);
    w.document.body.innerHTML = "<p style='font-family:sans-serif;padding:24px'>QR 라이브러리를 불러오지 못했습니다. 인터넷 연결을 확인해 주세요.</p>";
    return;
  }
  const seats = printableSeats().filter((s) => !seatIds || seatIds.has(String(s.seatId)));
  const tName = String(globalLayoutTournamentMeta()?.name || "").trim();
  const cards = seats
    .map((s) => {
      const label = seatLabel(s);
      return `<div class="card">
        <div class="seat">SEAT ${escapeHtml(label)}</div>
        <div class="qr">${qrSvg(qrcode, seatCheckUrl(tid, s.seatId))}</div>
        <div class="hint">딜러 착석 시 휴대폰 카메라로 찍어 주세요</div>
        ${tName ? `<div class="t">${escapeHtml(tName)}</div>` : ""}
      </div>`;
    })
    .join("");
  w.document.open();
  w.document.write(`<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8">
<title>좌석 QR${tName ? ` — ${escapeHtml(tName)}` : ""}</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, "Pretendard", "Apple SD Gothic Neo", sans-serif; color: #000; background: #fff; }
  .bar { padding: 12px 16px; display: flex; gap: 12px; align-items: center; border-bottom: 1px solid #ddd; }
  .bar button { font-size: 15px; padding: 8px 18px; border-radius: 8px; border: 1px solid #111; background: #111; color: #fff; cursor: pointer; }
  .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10mm; padding: 10mm; }
  .card { border: 1.5px dashed #999; border-radius: 4mm; padding: 6mm 5mm; text-align: center; break-inside: avoid; page-break-inside: avoid; }
  .seat { font-size: 26pt; font-weight: 900; letter-spacing: 0.02em; }
  .qr svg { width: 48mm; height: 48mm; margin: 3mm auto; display: block; }
  .hint { font-size: 9pt; color: #333; }
  .t { font-size: 8pt; color: #777; margin-top: 2mm; }
  @media print { .bar { display: none; } .grid { padding: 0; } @page { margin: 10mm; } }
</style></head><body>
<div class="bar"><button onclick="window.print()">인쇄</button><span>${seats.length}개 테이블</span></div>
<div class="grid">${cards || "<p>Seat 가 없습니다.</p>"}</div>
</body></html>`);
  w.document.close();
}

function fmtDateTime(ms) {
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function renderModal() {
  if (!modalEl) return;
  const at = getDisplaySettings().seatCheckAt;
  const body = modalEl.querySelector("[data-qr-body]");
  if (!body) return;
  body.innerHTML = `
    <p class="gl-seat-qr__status ${at ? "is-on" : ""}">
      ${at ? `켜짐 · ${escapeHtml(fmtDateTime(at))}부터` : "꺼짐"}
    </p>
    <p class="gl-ops-note-modal__hint">
      테이블마다 QR 을 두면, 딜러가 앉을 때 휴대폰 카메라로 찍어 본인 계정으로 착석을 확인합니다.
      캔버스 Seat 왼쪽 위에 <b>✓</b> 찍음 · <b>⏳</b> 기다리는 중 · <b style="color:#f87171">⚠</b> 교대 시간(10분, 즉시확인은 5분)이 지나도 안 찍음 으로 보입니다.
      켠 시각 이후의 배치만 확인합니다.
    </p>
    <p class="gl-ops-note-modal__hint">QR 은 Seat 를 다른 카드로 옮겨도 그대로 쓸 수 있습니다. Seat 를 지웠다 새로 만들면 다시 인쇄해 주세요.
</p>
    <p class="gl-ops-note-modal__hint">근무자는 한핏 앱 안의 <b>「QR 찍기」</b>(휴대폰 TV 화면 위 · 교대 알림 창 · index「내 자리」)로 찍는 것을 권합니다.
    휴대폰 기본 카메라로 찍어도 되지만, iPhone 은 Safari 가 열려 홈 화면 앱과 로그인이 따로라 한 번 더 로그인해야 할 수 있습니다.</p>
    <p class="gl-ops-note-modal__hint">테이블 ${printableSeats().length}개</p>`;
  const toggle = modalEl.querySelector("[data-qr-toggle]");
  if (toggle) toggle.textContent = at ? "끄기" : "켜기";
}

function closeModal() {
  modalEl?.remove();
  modalEl = null;
  offSettings?.();
  offSettings = null;
  document.removeEventListener("keydown", onKeydown, true);
}

function onKeydown(e) {
  if (e.key === "Escape" && modalEl) {
    e.stopPropagation();
    closeModal();
  }
}

export function openSeatQrModal() {
  if (!canManageGlobalLayoutOps() || !GL.tournamentId) return;
  closeModal();
  modalEl = document.createElement("div");
  modalEl.className = "gl-insight-modal gl-ops-note-modal gl-seat-qr";
  modalEl.setAttribute("role", "dialog");
  modalEl.setAttribute("aria-modal", "true");
  modalEl.innerHTML = `
    <div class="gl-insight-modal__backdrop" data-qr-close></div>
    <div class="gl-insight-modal__card">
      <div class="gl-insight-modal__head">
        <h2 class="gl-insight-modal__title">QR 착석 확인</h2>
        <button type="button" class="gl-insight-modal__x" data-qr-close aria-label="닫기">✕</button>
      </div>
      <div class="gl-insight-modal__body" data-qr-body></div>
      <div class="gl-insight-modal__foot">
        <button type="button" class="pill-inline" data-qr-toggle>켜기</button>
        <button type="button" class="pill-inline is-primary" data-qr-print>QR 인쇄</button>
      </div>
    </div>`;
  modalEl.addEventListener("click", (e) => {
    const el = e.target instanceof Element ? e.target : null;
    if (el?.closest("[data-qr-close]")) closeModal();
    else if (el?.closest("[data-qr-print]")) void openPrintWindow();
    else if (el?.closest("[data-qr-toggle]")) {
      const on = !getDisplaySettings().seatCheckAt;
      if (!on && !confirm("QR 착석 확인을 끌까요? 캔버스의 ✓·⚠ 표시가 사라집니다.")) return;
      void setSeatCheckEnabled(on).catch((err) => {
        console.warn("seat check toggle:", err);
        alert("설정을 저장하지 못했습니다.");
      });
    }
  });
  offSettings = onDisplaySettingsChange(renderModal);
  document.body.appendChild(modalEl);
  document.addEventListener("keydown", onKeydown, true);
  renderModal();
}

let bound = false;
/** 헤더 「QR」 버튼 — 관리자에게만 보임 (매초 타이머에서 불림) */
export function syncSeatQrButton() {
  const btn = document.getElementById("seatQrBtn");
  if (!btn) return;
  if (!bound) {
    bound = true;
    btn.addEventListener("click", () => openSeatQrModal());
  }
  const admin = canManageGlobalLayoutOps() && !!GL.tournamentId;
  if (btn.hidden === admin) btn.hidden = !admin;
  btn.classList.toggle("is-on", admin && getDisplaySettings().seatCheckAt > 0);
}
