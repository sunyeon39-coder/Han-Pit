/** 통합 배치도 휴대폰 화면 — 하단 독, 상단 막대 자동 숨김, PC/휴대폰 배치 전환 — ui-events.js 에서 분리 */
import { GL } from "./state.js";
import { layoutIsMobile } from "../layout/layout-main-route-env.js";
import { refreshGlobalLayoutPcOpsPanel, renderSeats, setPanelOpen } from "./panel-ui.js";

/** 휴대폰 하단 독 접기·높이 끌기 — bindGlobalLayoutEventHandlers 에서 분리 */
export function bindMobileDockEvents() {
  // 폴더블 독(아래 대기·Seat 패널) 접기·펼치기
  const dockToggle = document.getElementById("glDockToggle");
  const applyDockCollapsed = (collapsed) => {
    document.body.classList.toggle("gl-dock-collapsed", collapsed);
    dockToggle?.setAttribute("aria-expanded", collapsed ? "false" : "true");
    const label = dockToggle?.querySelector(".gl-dock-toggle__label");
    if (label) label.textContent = collapsed ? "대기 · Seat 펼치기" : "대기 · Seat 접기 · 끌어서 높이 조절";
  };
  // 처음엔 항상 아래로 숨겨 둔다 — 손잡이(-)를 탭하거나 끌어 올리면 펼쳐진다.
  applyDockCollapsed(true);
  const toggleDockCollapsed = () => {
    applyDockCollapsed(!document.body.classList.contains("gl-dock-collapsed"));
  };
  // 딜러 찾기에서 대기자를 고르면 접힌 독을 펼친다 (dealer-finder.js goToWaiting)
  GL.expandDock = () => {
    if (document.body.classList.contains("gl-dock-collapsed")) applyDockCollapsed(false);
  };

  // 손잡이를 위아래로 끌면 독 높이 조절(화면의 25~80%), 그냥 탭하면 접기·펼치기
  const DOCK_HEIGHT_KEY = "hanpit_gl_dock_height_ratio_v1";
  const applyDockHeightRatio = (ratio) => {
    const r = Math.min(0.8, Math.max(0.25, Number(ratio) || 0));
    if (!r) return;
    document.body.style.setProperty("--gl-dock-h", `${Math.round(r * 1000) / 10}vh`);
  };
  try {
    const saved = Number(localStorage.getItem(DOCK_HEIGHT_KEY));
    if (saved) applyDockHeightRatio(saved);
  } catch {
    /* ignore */
  }
  let dockDrag = null;
  dockToggle?.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    dockDrag = { id: e.pointerId, y: e.clientY, moved: false, ratio: 0 };
    try {
      dockToggle.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  });
  dockToggle?.addEventListener("pointermove", (e) => {
    if (!dockDrag || e.pointerId !== dockDrag.id) return;
    if (!dockDrag.moved && Math.abs(e.clientY - dockDrag.y) < 8) return;
    if (!dockDrag.moved) {
      dockDrag.moved = true;
      if (document.body.classList.contains("gl-dock-collapsed")) toggleDockCollapsed();
      GL.pcPanel?.style.setProperty("transition", "none");
    }
    const vh = window.innerHeight || 1;
    dockDrag.ratio = (vh - e.clientY) / vh;
    applyDockHeightRatio(dockDrag.ratio);
  });
  const endDockDrag = (e) => {
    if (!dockDrag || e.pointerId !== dockDrag.id) return;
    const drag = dockDrag;
    dockDrag = null;
    GL.pcPanel?.style.removeProperty("transition");
    if (!drag.moved) {
      if (e.type === "pointerup") toggleDockCollapsed();
      return;
    }
    try {
      localStorage.setItem(DOCK_HEIGHT_KEY, String(Math.min(0.8, Math.max(0.25, drag.ratio))));
    } catch {
      /* ignore */
    }
  };
  dockToggle?.addEventListener("pointerup", endDockDrag);
  dockToggle?.addEventListener("pointercancel", endDockDrag);
}

/** 휴대폰 상단 막대 자동 숨김·스와이프 — bindGlobalLayoutEventHandlers 에서 분리 */
export function bindTopbarAutoHideEvents() {
  // 폴더블 독 모드 — 상단 메뉴(topbar)는 기본 숨김(css/global-layout.css). TOPIC 줄을 탭하거나
  // 아래로 끌면 내려오고, 위로 밀거나 바깥을 누르거나 8초간 손대지 않으면 다시 숨는다.
  const topbarEl = document.querySelector(".topbar");
  const TOPBAR_AUTO_HIDE_MS = 8000;
  let topbarHideTimer = 0;
  const setTopbarOpen = (open) => {
    window.clearTimeout(topbarHideTimer);
    document.body.classList.toggle("gl-topbar-open", open);
    if (open) topbarHideTimer = window.setTimeout(() => setTopbarOpen(false), TOPBAR_AUTO_HIDE_MS);
  };
  const watchTopbarSwipe = (el, { dir, onTap }) => {
    let start = null;
    el?.addEventListener("pointerdown", (e) => {
      start = { id: e.pointerId, y: e.clientY, done: false };
    });
    el?.addEventListener("pointermove", (e) => {
      if (!start || start.done || e.pointerId !== start.id) return;
      const dy = e.clientY - start.y;
      if (dir > 0 ? dy > 24 : dy < -24) {
        start.done = true;
        setTopbarOpen(dir > 0);
      }
    });
    const end = (e) => {
      if (!start || e.pointerId !== start.id) return;
      const s = start;
      start = null;
      if (!s.done && e.type === "pointerup" && onTap) onTap();
    };
    el?.addEventListener("pointerup", end);
    el?.addEventListener("pointercancel", end);
  };
  watchTopbarSwipe(document.getElementById("topicBar"), { dir: 1, onTap: () => setTopbarOpen(true) });
  watchTopbarSwipe(topbarEl, { dir: -1 });
  document.addEventListener(
    "pointerdown",
    (e) => {
      if (!document.body.classList.contains("gl-topbar-open")) return;
      if (topbarEl?.contains(e.target)) {
        setTopbarOpen(true); // 메뉴 안에서 조작 중이면 자동 숨김 타이머 연장
        return;
      }
      if (document.getElementById("topicBar")?.contains(e.target)) return;
      setTopbarOpen(false);
    },
    true
  );
}

/** 화면 크기·복귀 때 PC/휴대폰 배치 다시 맞추기 — bindGlobalLayoutEventHandlers 에서 분리 */
export function bindLayoutModeViewportSync() {
  // 화면 크기에 맞춰 목록형 ↔ 캔버스(독) 전환. iOS PWA 는 백그라운드로 나갈 때 잠깐 작은 크기로
  // resize 를 보내고, 돌아올 때는 resize 없이 원래 크기로 복귀하는 경우가 있어서 — 그대로 두면
  // 폴더블에서 목록형에 갇혀 아래 대기·Seat 독이 사라진다. 포그라운드 복귀 때도 다시 맞춘다.
  let lastLayoutMobile = layoutIsMobile();
  const syncLayoutModeToViewport = () => {
    const mobile = layoutIsMobile();
    const changed = mobile !== lastLayoutMobile;
    lastLayoutMobile = mobile;
    GL.mobileSheet?.classList.remove("open");
    if (mobile) setPanelOpen(false);
    else if (changed) setPanelOpen(true);
    renderSeats(GL.globalSeats);
    if (!mobile) refreshGlobalLayoutPcOpsPanel();
  };
  window.addEventListener("resize", syncLayoutModeToViewport);
  const resyncLayoutModeOnResume = () => {
    if (document.visibilityState === "hidden") return;
    const recheck = () => {
      if (layoutIsMobile() !== lastLayoutMobile) syncLayoutModeToViewport();
    };
    requestAnimationFrame(recheck);
    window.setTimeout(recheck, 300);
    window.setTimeout(recheck, 1000);
  };
  document.addEventListener("visibilitychange", resyncLayoutModeOnResume);
  window.addEventListener("pageshow", resyncLayoutModeOnResume);
  window.addEventListener("focus", resyncLayoutModeOnResume);
}
