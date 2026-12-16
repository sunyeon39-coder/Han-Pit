import { db } from "../firebase.js";
import {
  collection,
  doc,
  getDoc,
  setDoc,
  onSnapshot
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { openModal, closeModal } from "../shared/dom-utils.js";
import { getStableEventBoxPaletteClass } from "../global-layout/event-box-palette.js";
import { IX } from "./state.js";
import { getTournamentId } from "./core-utils.js";
import {
  MAP_SEAT_SIZE,
  MAP_PADDING,
  applySeatMapCanvasSize,
  focusSeatMapViewportTopLeft
} from "./seat-map-geometry.js";
import {
  seatMapSelectedIds,
  refreshSeatMapEditorToolbar,
  alignEditorSeats,
  deleteSelectedEditorSeats,
  clearSeatMapSelection,
  loadMapEditor,
  renderEditor
} from "./seat-map-editor.js";

/* ===============================
   SEAT MAP (ADD ONLY)
   DOM·seatMapLayout·seatMapData·editorSeats 는 ./state.js 의 IX 에서 참조합니다.
=============================== */

export let seatMapEditMode = false;

/* ===============================
   MAP SIZE HELPERS
=============================== */

/* ===============================
   LOAD MAP LAYOUT
=============================== */

async function loadSeatMapLayout() {
  try {
    const snap = await getDoc(doc(db, "layout_shared", "floor_map"));

    if (!snap.exists()) {
      IX.seatMapLayout = [];
      applySeatMapCanvasSize(IX.seatMapCanvas, []);
      return;
    }

    const data = snap.data() || {};
    IX.seatMapLayout = Array.isArray(data.seats) ? data.seats : [];
    applySeatMapCanvasSize(IX.seatMapCanvas, IX.seatMapLayout);
  } catch (err) {
    console.error("loadSeatMapLayout error", err);
  }
}

/* ===============================
   RENDER MAP
=============================== */

function renderSeatMap() {
  if (!IX.seatMapCanvas) return;

  IX.seatMapCanvas.innerHTML = "";
  applySeatMapCanvasSize(IX.seatMapCanvas, IX.seatMapLayout);

  IX.seatMapLayout.forEach((seat) => {
    const seatId = String(seat.id || "");
    const x = Number(seat.x || 0);
    const y = Number(seat.y || 0);

    const info = IX.seatMapData.get(seatId);

    const el = document.createElement("div");
    el.className = "map-seat";

    if (info) {
      el.classList.add("filled");
      el.classList.add(
        getStableEventBoxPaletteClass(info.eventId, info.boxId)
      );
    }

    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    el.innerText = seat.label || seatId;

    IX.seatMapCanvas.appendChild(el);
  });
}

function setSeatMapEditMode(editing) {
  seatMapEditMode = editing === true;
  if (!seatMapEditMode) clearSeatMapSelection();
  IX.seatMapEditActions?.classList.toggle("hidden", !seatMapEditMode);
  const canEdit = IX.seatMapOpenEditorBtn?.dataset.canEdit === "1";
  if (IX.seatMapOpenEditorBtn) {
    IX.seatMapOpenEditorBtn.classList.toggle("hidden", seatMapEditMode || !canEdit);
  }
  refreshSeatMapEditorToolbar();
}

/* ===============================
   WATCH SEAT DATA
=============================== */

let stopSeatMapWatch = null;

export function disposeSeatMapRealtime() {
  if (stopSeatMapWatch) {
    stopSeatMapWatch();
    stopSeatMapWatch = null;
  }
}

function bindSeatMapRealtime() {
  disposeSeatMapRealtime();
  stopSeatMapWatch = onSnapshot(
    collection(db, "layout_events"),
    (snap) => {
      IX.seatMapData.clear();
      // layout_events 는 모든 대회 공용 — 다른 대회 좌석이 이 대회 맵에 "배치됨"으로 칠해지지 않게 거른다
      const tid = getTournamentId();
      const eventIds = new Set((IX.events || []).map((e) => String(e?.id || "").trim()));

      snap.docs.forEach((d) => {
        const data = d.data() || {};
        const docTid = String(data.tournamentId || "").trim();
        if (tid && (docTid ? docTid !== tid : !eventIds.has(String(data.eventId || "").trim()))) return;
        const seats = Array.isArray(data.seats) ? data.seats : [];

        seats.forEach((seat) => {
          const id = String(seat.id || seat.label || "");
          if (!id) return;

          IX.seatMapData.set(id, {
            eventId: String(data.eventId || "").trim(),
            boxId: String(data.boxId || "").trim(),
            person: seat.person
          });
        });
      });

      if (!seatMapEditMode) renderSeatMap();
    },
    (err) => {
      console.error("bindSeatMapRealtime error:", err);
    }
  );
}

/* ===============================
   MAP EDITOR (same modal)
=============================== */

/* add seat */

let indexSeatMapControlsWired = false;

export function wireSeatMapListeners() {
  if (indexSeatMapControlsWired) return;

  try {
  IX.seatMapBtn?.addEventListener("click", () => {
    setSeatMapEditMode(false);
    openModal(IX.seatMapModal);
    bindSeatMapRealtime();
    renderSeatMap();
    void loadSeatMapLayout()
      .then(() => {
        renderSeatMap();
        requestAnimationFrame(() => {
          focusSeatMapViewportTopLeft(IX.seatMapScroll);
        });
      })
      .catch((err) => {
        console.error("loadSeatMapLayout error:", err);
        alert("배치도를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.");
      });
  });

  IX.seatMapCloseBtn?.addEventListener("click", () => {
    setSeatMapEditMode(false);
    disposeSeatMapRealtime();
    closeModal(IX.seatMapModal);
  });

  IX.addSeatBtn?.addEventListener("click", () => {
  const id = String(IX.editorSeats.length + 1);

  const pad = MAP_PADDING / 2;
  const step = MAP_SEAT_SIZE + 16;
  const index = IX.editorSeats.length;
  IX.editorSeats.push({
    id,
    label: id,
    x: pad + (index % 8) * step,
    y: pad + Math.floor(index / 8) * step
  });

  seatMapSelectedIds.clear();
  seatMapSelectedIds.add(id);
  renderEditor();

  requestAnimationFrame(() => {
    focusSeatMapViewportTopLeft(IX.seatMapScroll);
  });
});

  IX.deleteSeatMapBtn?.addEventListener("click", () => {
    deleteSelectedEditorSeats();
  });

  IX.alignSeatMapRowBtn?.addEventListener("click", () => {
    alignEditorSeats("row");
  });

  IX.alignSeatMapColBtn?.addEventListener("click", () => {
    alignEditorSeats("col");
  });

/* save */

  IX.saveMapBtn?.addEventListener("click", async () => {
    try {
      await setDoc(
        doc(db, "layout_shared", "floor_map"),
        { seats: IX.editorSeats },
        { merge: true }
      );
    } catch (err) {
      console.error("save floor_map error:", err);
      alert(`맵 저장 실패: ${err?.code || err?.message || err}`);
      return;
    }

    IX.seatMapLayout = [...IX.editorSeats];
    setSeatMapEditMode(false);
    renderSeatMap();
    alert("맵 저장 완료");
  });

  IX.seatMapOpenEditorBtn?.addEventListener("click", async () => {
    setSeatMapEditMode(true);
    await loadMapEditor();

    requestAnimationFrame(() => {
      focusSeatMapViewportTopLeft(IX.seatMapScroll);
    });
  });

  IX.seatMapCanvas?.addEventListener("mousedown", (e) => {
    if (!seatMapEditMode) return;
    if (e.target.closest(".map-seat")) return;
    clearSeatMapSelection();
  });

  indexSeatMapControlsWired = true;
  } catch (err) {
    console.error("wireSeatMapListeners error:", err);
  }
}
