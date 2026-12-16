/** index Seat 배치도 — 캔버스 크기·경계 계산, 왼쪽 위로 스크롤 (seat-map.js 에서 분리) */


const MAP_BASE_WIDTH = 1400;
const MAP_BASE_HEIGHT = 900;
export const MAP_SEAT_SIZE = 48;
export const MAP_PADDING = 120;

function getSeatMapBounds(seats = []) {
  if (!Array.isArray(seats) || seats.length === 0) {
    return {
      width: MAP_BASE_WIDTH,
      height: MAP_BASE_HEIGHT
    };
  }

  let maxX = 0;
  let maxY = 0;

  seats.forEach((seat) => {
    const x = Number(seat?.x || 0);
    const y = Number(seat?.y || 0);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  });

  return {
    width: Math.max(MAP_BASE_WIDTH, Math.ceil(maxX + MAP_SEAT_SIZE + MAP_PADDING)),
    height: Math.max(MAP_BASE_HEIGHT, Math.ceil(maxY + MAP_SEAT_SIZE + MAP_PADDING))
  };
}

export function applySeatMapCanvasSize(canvasEl, seats = []) {
  if (!canvasEl) return;

  const bounds = getSeatMapBounds(seats);
  canvasEl.style.width = `${bounds.width}px`;
  canvasEl.style.height = `${bounds.height}px`;
}

/** 기본 진입: 캔버스 왼쪽 위(0,0) 기준 */
export function focusSeatMapViewportTopLeft(scrollEl) {
  if (!scrollEl) return;
  scrollEl.scrollLeft = 0;
  scrollEl.scrollTop = 0;
}
