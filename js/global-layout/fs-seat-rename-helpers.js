/** 좌석 번호 바꾸기·카드 이동 공통 보조 — 문서 찾기, 같은 사람 중복 좌석 정리, 고아 문서 삭제, 배치 요약 다시 맞추기 (fs-seat-rename-move.js 에서 분리) */
import { buildSeatClearedNotificationWrite } from "../shared/seat-notification-push.js";
import { db } from "../firebase.js";
import {
  deleteDoc,
  doc,
  getDoc,
  serverTimestamp,
  setDoc
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { GL } from "./state.js";
import {
  ensureGlobalSeatFirestoreDoc,
  getAttendanceRef,
  isEmptyPerson,
  listGlobalSeatDocRefsBySeatId,
  parseGlobalSeatDocId,
  resolveGlobalSeatFirestoreDoc,
  resolveSeatEventBox
} from "./utils.js";
import { getCandidateSeatRefsForPerson } from "./seat-candidates.js";
import { getSeatById } from "./panel-ui.js";
import { syncLayoutProjection } from "./fs-layout-projection.js";
import { resolveEventIdForSave } from "./tournament-events.js";

/** 일괄 삭제 뒤 — 건드린 카드·Box 의 배치 요약을 한 번씩만 다시 맞춘다 */
export async function syncLayoutProjectionKeys(keys) {
  await Promise.all(
    [...keys].map(async (key) => {
      const [eventId, boxId] = String(key).split("\t");
      if (!eventId || !boxId) return;
      try {
        await syncLayoutProjection(eventId, boxId);
      } catch (err) {
        console.warn("bulk projection sync:", err?.code || err);
      }
    })
  );
}

export async function clearDuplicatePersonSeatsExcept(
  person = {},
  excludeSeatId = "",
  now = Date.now()
) {
  const refs = getCandidateSeatRefsForPerson(
    db,
    GL.tournamentId,
    GL.globalSeats,
    person,
    excludeSeatId
  );
  const touched = new Set();

  // 후보 좌석들은 서로 다른 문서라 순서를 지킬 이유가 없다 — 순차 await 대신
  // 조회를 한 번에 병렬로 보내 후보 수만큼 늘어나던 왕복 시간을 없앤다.
  const snaps = await Promise.all(
    refs.map(async (ref) => {
      try {
        return { ref, snap: await getDoc(ref) };
      } catch (err) {
        console.warn("clearDuplicatePersonSeatsExcept getDoc:", err);
        return null;
      }
    })
  );

  const sourceUid = String(person.uid || "").trim();
  const sourceEmail = String(person.email || "").trim().toLowerCase();

  const writes = [];
  for (const entry of snaps) {
    if (!entry || !entry.snap.exists()) continue;
    const { ref, snap } = entry;
    const data = snap.data() || {};
    const otherSeatId = String(data.seatId || "").trim();
    const kEvent = String(data.currentEventId || data.mappedEventId || "").trim();
    const kBox = String(data.boxId || "").trim();
    if (kEvent && kBox) touched.add(`${kEvent}__${kBox}`);

    writes.push(
      setDoc(
        ref,
        {
          person: "비어있음",
          personUid: "",
          personEmail: "",
          seatedAt: null,
          status: "empty",
          updatedAt: now,
          updatedAtServer: serverTimestamp()
        },
        { merge: true }
      )
    );

    // 이 후보 좌석이 (uid/email 기준으로) 지금 남겨두는 사람과 "확실히 같은 사람"이면
    // 그 사람의 출석 상태는 이 함수 호출 뒤 applyGlobalSeatRename이 새 좌석 기준으로
    // 갱신하므로 여기서 건드리지 않는다. 반대로 이름만으로 매칭돼 실제로는 다른 사람일
    // 수 있는 경우, 이 좌석 문서의 실제 personUid를 기준으로 그 사람의 출석 상태를
    // "대기"로 되돌려 놓지 않으면 "배치중"인데 실제로는 어떤 좌석에도 없는 유령 상태가 남는다.
    const dataUid = String(data.personUid || "").trim();
    const dataEmail = String(data.personEmail || "").trim().toLowerCase();
    const dataName = String(data.person || "").trim();
    const isConfirmedSamePerson =
      (sourceUid && dataUid && sourceUid === dataUid) ||
      (sourceEmail && dataEmail && sourceEmail === dataEmail);
    if (!isConfirmedSamePerson && dataUid && !isEmptyPerson(dataName)) {
      writes.push(
        setDoc(
          getAttendanceRef(db, GL.tournamentId, dataUid),
          {
            uid: dataUid,
            email: String(data.personEmail || "").trim(),
            name: dataName,
            tournamentId: GL.tournamentId,
            status: "waiting",
            statusChangedAt: now,
            updatedAt: now,
            updatedAtServer: serverTimestamp()
          },
          { merge: true }
        ).catch((err) => console.warn("clearDuplicatePersonSeatsExcept attendance sync:", err))
      );
      // dealer_attendance만 "대기"로 되돌리고 layout_notifications를 안 건드리면
      // index/layout의 "내 배치됨 · Seat n" 배지가 이미 비워진 좌석을 계속 가리킨다.
      writes.push(
        setDoc(
          doc(db, "layout_notifications", dataUid),
          buildSeatClearedNotificationWrite({ createdAt: now, updatedAtServer: serverTimestamp() }),
          { merge: true }
        ).catch((err) => console.warn("clearDuplicatePersonSeatsExcept notification sync:", err))
      );
    }

    if (otherSeatId) {
      const oidx = GL.globalSeats.findIndex(
        (s) => String(s.seatId || "").trim() === otherSeatId
      );
      if (oidx >= 0) {
        GL.globalSeats[oidx] = {
          ...GL.globalSeats[oidx],
          person: "비어있음",
          personUid: "",
          personEmail: "",
          seatedAt: null,
          status: "empty"
        };
      }
    }
  }

  await Promise.all(writes);
  return touched;
}

export async function deleteOrphanGlobalSeatDocsForSeatId(seatId = "", keepDocId = "") {
  const keep = String(keepDocId || "").trim();
  const rows = await listGlobalSeatDocRefsBySeatId(GL.tournamentId, seatId);
  await Promise.all(
    rows
      .filter((row) => !(keep && row.id === keep))
      .map((row) =>
        deleteDoc(row.ref).catch((err) => {
          console.error("deleteOrphanGlobalSeatDocsForSeatId error:", err);
        })
      )
  );
}

export function seatCardPairDiffers(prevE, prevB, nextE, nextB, eventCards = []) {
  const pe = resolveEventIdForSave(prevE, eventCards) || String(prevE || "").trim();
  const ne = resolveEventIdForSave(nextE, eventCards) || String(nextE || "").trim();
  const pb = String(prevB || "").trim() || "1";
  const nb = String(nextB || "").trim() || "1";
  if (pe !== ne) return true;
  if (pb !== nb) return true;
  if (String(prevE || "").trim() !== String(nextE || "").trim()) return true;
  return false;
}

/** Firestore global_seats 문서 — doc id·seatId 쿼리·로컬 복구 */
export async function findGlobalSeatDocRef(seatId = "", eventCards = []) {
  const sid = String(seatId || "").trim();
  if (!sid || !GL.tournamentId) return null;

  const seat = getSeatById(sid);
  const pairs = [];
  if (seat) {
    pairs.push(resolveSeatEventBox(seat));
  }
  for (const s of GL.globalSeats || []) {
    if (String(s.seatId || "").trim() !== sid) continue;
    pairs.push(resolveSeatEventBox(s));
  }

  let resolved =
    (await resolveGlobalSeatFirestoreDoc(seat || { seatId: sid }, GL.tournamentId, pairs)) ||
    (await ensureGlobalSeatFirestoreDoc(seat || { seatId: sid }, GL.tournamentId, pairs));

  if (!resolved?.snap?.exists()) return null;

  const data = resolved.data || {};
  const parsed = parseGlobalSeatDocId(resolved.docId, sid);
  const rawE = String(seat?.currentEventId || seat?.mappedEventId || "").trim();
  const eventId =
    String(data.currentEventId || data.mappedEventId || parsed?.eventId || "").trim() ||
    resolveEventIdForSave(rawE, eventCards) ||
    rawE;
  const boxId = String(data.boxId || parsed?.boxId || "").trim() || "1";

  if (seat && resolved.docId) {
    const idx = GL.globalSeats.findIndex((s) => String(s.seatId || "").trim() === sid);
    if (idx >= 0) {
      GL.globalSeats[idx] = {
        ...GL.globalSeats[idx],
        __firestoreDocId: resolved.docId,
        currentEventId: eventId,
        mappedEventId: eventId,
        boxId
      };
    }
  }

  return {
    ref: resolved.ref,
    snap: resolved.snap,
    eventId,
    boxId
  };
}
