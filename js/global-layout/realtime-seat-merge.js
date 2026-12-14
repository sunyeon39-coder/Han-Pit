/** 서버 좌석 스냅샷과 방금 바꾼 로컬 좌석 합치기 (늦게 온 스냅샷이 로컬 변경을 덮지 않게) — realtime.js 에서 분리 */
import { GL } from "./state.js";
import { getGlobalSeatSeatedAtMs, isEmptyPerson } from "./utils.js";

/** Firestore 전파 전 캐시 스냅샷이 방금 배치한 좌석을 비우는 것 방지 */
const RECENT_LOCAL_SEAT_MS = 12000;

function shouldKeepLocalSeatOverRemoteEmpty(prevSeat, nextSeat) {
  const prevName = String(prevSeat?.person || "").trim();
  const nextName = String(nextSeat?.person || "").trim();
  if (isEmptyPerson(prevName) || !isEmptyPerson(nextName)) return false;
  const seatedAt = getGlobalSeatSeatedAtMs(prevSeat);
  if (!seatedAt) return false;
  return Date.now() - seatedAt < RECENT_LOCAL_SEAT_MS;
}

/**
 * 방금 로컬에서 비운(clearSeat/dedup) 좌석 — 아직 이 변경이 반영되지 않은(지연/캐시) 서버
 * 스냅샷이 "여전히 점유중"으로 도착해도, 짧은 유예 시간 동안은 되돌리지 않는다. 안 그러면
 * 비우기 확인 직후 잠깐 원래 사람이 다시 보였다가 실제 커밋된 스냅샷이 도착해야 비워지는
 * 것처럼 보여 "즉각 안 비워진다"는 체감 지연이 생긴다 — shouldKeepLocalSeatOverRemoteEmpty의
 * 반대 방향 버전.
 */
function shouldKeepLocalSeatOverRemoteOccupied(prevSeat, nextSeat) {
  const prevName = String(prevSeat?.person || "").trim();
  const nextName = String(nextSeat?.person || "").trim();
  if (!isEmptyPerson(prevName) || isEmptyPerson(nextName)) return false;
  const clearedAt = Number(prevSeat?.__localClearedAt || 0);
  if (!clearedAt) return false;
  // 비운 뒤에 새로 앉힌 배치(seatedAt이 비운 시각 이후)는 지연 스냅샷이 아니라 진짜 새
  // 상태다 — 이것까지 막으면 방금 한 배치가 화면에 안 뜬다.
  const nextSeatedAt = Number(nextSeat?.seatedAt?.toMillis?.() ?? nextSeat?.seatedAt ?? 0) || 0;
  if (nextSeatedAt >= clearedAt - 2000) return false;
  return Date.now() - clearedAt < RECENT_LOCAL_SEAT_MS;
}

function isRecentLocalSeatAdd(seat) {
  const sid = String(seat?.seatId || "").trim();
  // setDoc 이 아직 안 끝난(pending) 좌석이면 시간 유예와 무관하게 계속 보존한다.
  // 네트워크가 느려서 12초(RECENT_LOCAL_SEAT_MS)를 넘겨도, 저장이 실제로 끝날 때까지는
  // "아직 스냅샷에 없다"는 이유만으로 캔버스에서 지우면 안 된다.
  if (sid && GL.pendingLocalSeatIds?.has(sid)) return true;
  const addedAt = Number(seat?.__localAddedAt || 0);
  if (!addedAt) return false;
  return Date.now() - addedAt < RECENT_LOCAL_SEAT_MS;
}

export function mergeGlobalSeatsFromSnapshot(prevSeats = [], nextSeats = []) {
  const prevById = new Map();
  for (const seat of prevSeats) {
    const sid = String(seat?.seatId || "").trim();
    if (sid) prevById.set(sid, seat);
  }
  const nextIds = new Set(
    nextSeats.map((s) => String(s?.seatId || "").trim()).filter(Boolean)
  );
  const merged = nextSeats.map((next) => {
    const sid = String(next?.seatId || "").trim();
    const prev = sid ? prevById.get(sid) : null;
    if (!prev) return next;
    if (shouldKeepLocalSeatOverRemoteEmpty(prev, next)) {
      return {
        ...next,
        person: prev.person,
        personUid: prev.personUid,
        personEmail: prev.personEmail,
        seatedAt: prev.seatedAt,
        status: prev.status || next.status || "occupied"
      };
    }
    if (shouldKeepLocalSeatOverRemoteOccupied(prev, next)) {
      return {
        ...next,
        person: "비어있음",
        personUid: "",
        personEmail: "",
        seatedAt: null,
        status: "empty",
        __localClearedAt: prev.__localClearedAt
      };
    }
    return next;
  });
  // 방금 로컬에서 만든 좌석이 아직 서버 스냅샷에 반영되기 전이라면
  // 스냅샷 목록에 없더라도 잠시 유지한다 — 생성 도중 박스가 사라지는 것 방지.
  const preservedLocalAdds = prevSeats.filter((seat) => {
    const sid = String(seat?.seatId || "").trim();
    if (!sid || nextIds.has(sid)) return false;
    return isRecentLocalSeatAdd(seat);
  });
  return preservedLocalAdds.length ? [...merged, ...preservedLocalAdds] : merged;
}
