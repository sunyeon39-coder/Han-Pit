/**
 * 퇴근하면 Seat 비우기 — 출석(dealer_attendance)이 퇴근(checked_out)으로 바뀌면 서버가 그 사람의
 * 통합배치도 좌석을 정리한다. 근무자 본인 퇴근은 좌석 쓰기 권한이 없어, 예전엔 퇴근한 사람이 Seat 에
 * 앉은 채로 남았다(관리자가 직접 비울 때까지). 관리자 퇴근 처리(clearUserFromGlobalSeats)와 같은 규칙:
 *   - 앉아 있던 좌석: 비우고 배치 이력에 "퇴근"(checkout)으로 남긴다. 그 좌석에 교대 예약
 *     (incomingPerson)이 걸려 있으면 그대로 둬서 서버 10분 확정 때 그 사람이 들어간다.
 *   - 교대 예약으로 잡혀 있던 좌석: 예약만 취소한다(기존 점유자는 그대로).
 * 관리자 퇴근 처리로 이미 비워졌으면 할 일이 없다(같은 결과, 두 번 해도 안전).
 * 처리 직전 출석을 다시 읽어, 그 사이 다시 출근했으면 아무것도 하지 않는다.
 */
const {onDocumentWritten} = require("firebase-functions/v2/firestore");

const SEAT_HISTORY_MAX = 40;
const norm = (v) => String(v || "").trim();
const isEmptyName = (n) => !norm(n) || norm(n) === "비어있음" || norm(n) === "-";

function toMs(v) {
  if (v == null) return 0;
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? v : 0;
  if (typeof v.toMillis === "function") return v.toMillis();
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** 이번 쓰기가 "퇴근으로 바뀜"인지 */
function becameCheckedOut(before, after) {
  if (!after) return false;
  return norm(after.status) === "checked_out" && norm(before && before.status) !== "checked_out";
}

/**
 * 순수 함수 — 좌석 데이터에서 이 사람을 빼는 패치 (바꿀 게 없으면 null)
 * FieldValue 는 쓰지 않는다(클라이언트 clearUserFromGlobalSeats 와 같은 값).
 */
function buildCheckoutSeatPatch(seat = {}, uid = "", now = Date.now(), leftAtMs = 0) {
  const safeUid = norm(uid);
  if (!safeUid) return null;
  const patch = {};
  if (norm(seat.personUid) === safeUid && !isEmptyName(seat.person)) {
    const history = Array.isArray(seat.seatHistory) ? seat.seatHistory.filter(Boolean) : [];
    const leftAt = leftAtMs > 0 ? leftAtMs : now;
    history.push({
      person: norm(seat.person),
      personUid: safeUid,
      personEmail: norm(seat.personEmail),
      seatedAt: toMs(seat.seatedAt) || leftAt,
      leftAt,
      reason: "checkout"
    });
    Object.assign(patch, {
      person: "비어있음",
      personUid: "",
      personEmail: "",
      seatedAt: null,
      status: "empty",
      seatHistory: history.slice(-SEAT_HISTORY_MAX)
    });
  }
  if (norm(seat.incomingPersonUid) === safeUid && !isEmptyName(seat.incomingPerson)) {
    Object.assign(patch, {
      incomingPerson: "",
      incomingPersonUid: "",
      incomingPersonEmail: "",
      incomingAt: null
    });
  }
  if (!Object.keys(patch).length) return null;
  return {...patch, updatedAt: now};
}

function buildCheckoutSeatClear({db, region}) {
  const clearCheckedOutSeats = onDocumentWritten(
    {document: "dealer_attendance/{docId}", region},
    async (event) => {
      const before = event.data && event.data.before && event.data.before.exists ? event.data.before.data() : null;
      const after = event.data && event.data.after && event.data.after.exists ? event.data.after.data() : null;
      if (!becameCheckedOut(before, after)) return;

      const docId = norm(event.params && event.params.docId);
      const sep = docId.indexOf("__");
      const tid = norm(after.tournamentId) || (sep > 0 ? docId.slice(0, sep) : "");
      const uid = norm(after.uid) || (sep > 0 ? docId.slice(sep + 2) : "");
      if (!tid || !uid) return;

      const seatsCol = db.collection(`tournaments/${tid}/global_seats`);
      const [occSnap, incSnap] = await Promise.all([
        seatsCol.where("personUid", "==", uid).get(),
        seatsCol.where("incomingPersonUid", "==", uid).get()
      ]);
      const refs = new Map();
      for (const d of [...occSnap.docs, ...incSnap.docs]) refs.set(d.ref.path, d.ref);
      if (!refs.size) return;

      const attRef = db.doc(`dealer_attendance/${docId}`);
      let cleared = 0;
      for (const ref of refs.values()) {
        try {
          const changed = await db.runTransaction(async (tx) => {
            const [seatSnap, attSnap] = await Promise.all([tx.get(ref), tx.get(attRef)]);
            // 그 사이 다시 출근했으면 건드리지 않는다
            if (!attSnap.exists || norm(attSnap.data().status) !== "checked_out") return false;
            if (!seatSnap.exists) return false;
            const now = Date.now();
            const patch = buildCheckoutSeatPatch(seatSnap.data() || {}, uid, now, toMs(attSnap.data().checkedOutAt));
            if (!patch) return false;
            tx.set(ref, patch, {merge: true});
            return true;
          });
          if (changed) cleared += 1;
        } catch (err) {
          console.error("[clearCheckedOutSeats]", ref.path, err);
        }
      }
      if (cleared) console.info("[clearCheckedOutSeats] cleared", cleared, "seat(s) for", uid, "in", tid);
    }
  );
  return {clearCheckedOutSeats};
}

module.exports = {buildCheckoutSeatClear, buildCheckoutSeatPatch, becameCheckedOut};
