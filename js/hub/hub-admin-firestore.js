import {
  doc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  collection
} from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { db } from "../firebase.js";
import { resolveDirectOpsRole, sanitizeAllowedEvents } from "../shared/auth-helpers.js";
import { getIsAdminUser, isValidDocId } from "./hub-helpers.js";
import { hasLeftoverTournamentData, purgeTournamentData, purgeTournamentOnServer } from "./tournament-purge.js";
import { hubState } from "./hub-state.js";
import { hubRefs } from "./hub-dom-refs.js";
import { upsertHubTournamentInCache, removeHubTournamentFromCache } from "./hub-loaders-realtime.js";
import {
  getTournamentById,
  populateTournamentSelect,
  renderAdminUserList,
  syncSelectedTournamentForm
} from "./hub-admin-ui.js";
import { renderTournaments } from "./hub-tournament-list.js";
import { buildOpsTournamentIds, requireHubSystemAdmin } from "./hub-admin-helpers.js";
export {
  assignEventCodeToUser,
  bulkAssignEventCodesToUsers,
  bulkRemoveUserCodes,
  grantEventDirectly,
  removeUserCode,
  revokeEventDirectly,
  showUserCode
} from "./hub-admin-user-access.js";

export async function saveTournament() {
  const {
    adminTournamentId,
    adminTournamentName,
    adminTournamentStartDate,
    adminTournamentEndDate,
    adminTournamentLogoText,
    adminEventCode
  } = hubRefs;

  if (!requireHubSystemAdmin("대회 저장")) return;

  const id = String(adminTournamentId?.value || "").trim();
  const name = String(adminTournamentName?.value || "").trim();
  const startDate = String(adminTournamentStartDate?.value || "").trim();
  const endDate = String(adminTournamentEndDate?.value || "").trim();
  const logoText = String(adminTournamentLogoText?.value || "").trim();
  const requiredCode = String(adminEventCode?.value || "").trim();

  if (!id || !name) {
    alert("대회 ID와 대회명을 입력해주세요.");
    return;
  }

  if (!isValidDocId(id)) {
    alert("대회 ID에는 '/' 문자를 사용할 수 없습니다.");
    return;
  }

  const selectedId = String(hubRefs.adminEventSelect?.value || "").trim();
  const isNewTournament = !getTournamentById(id);
  if (!isNewTournament && selectedId !== id) {
    const overwrite = confirm(`"${id}" 대회가 이미 있습니다. 내용을 덮어쓸까요?`);
    if (!overwrite) return;
  }

  try {
    // 예전에 같은 ID로 쓰던 대회의 카드·좌석·대기·출퇴근 기록이 남아 있으면 새 대회에 그대로 보인다
    if (isNewTournament && (await hasLeftoverTournamentData(id))) {
      const clear = confirm(
        `"${id}" ID로 예전에 사용한 데이터(이벤트 카드 · 좌석 · 대기 · 출퇴근 기록)가 남아 있습니다.\n` +
          "모두 지우고 새 대회로 시작할까요?\n\n[확인] 지우고 새로 시작  ·  [취소] 저장 안 함"
      );
      if (!clear) return;
      const purge = await purgeTournamentData(id);
      if (purge.failed.length) {
        alert(`이전 데이터 일부를 지우지 못했습니다: ${purge.failed.join(", ")}\n잠시 후 다시 시도해 주세요.`);
        return;
      }
    }

    await setDoc(
      doc(db, "tournaments", id),
      { name, startDate, endDate, logoText, requiredCode },
      { merge: true }
    );

    upsertHubTournamentInCache({ id, name, startDate, endDate, logoText, requiredCode });
    if (hubRefs.adminModal?.classList.contains("show")) {
      populateTournamentSelect();
      if (hubRefs.adminEventSelect) hubRefs.adminEventSelect.value = id;
      syncSelectedTournamentForm();
      renderAdminUserList();
    }
    alert("대회가 저장되었습니다.");
  } catch (err) {
    console.error(err);
    alert("대회 저장에 실패했습니다.");
  }
}

export async function deleteTournamentCurrent() {
  const { adminTournamentId } = hubRefs;

  if (!requireHubSystemAdmin("대회 삭제")) return;

  const id = String(adminTournamentId?.value || "").trim();
  if (!id) {
    alert("삭제할 대회가 없습니다.");
    return;
  }

  if (!isValidDocId(id)) {
    alert("유효하지 않은 대회 ID입니다.");
    return;
  }

  // 대회에 딸린 데이터까지 모두 지우므로(되돌릴 수 없음) 대회 ID를 직접 입력해 확인
  const typed = prompt(
    `"${id}" 대회와 이 대회의 모든 데이터를 삭제합니다.\n` +
      "이벤트 카드 · 좌석 · 대기 · 좌석 이력 · 출퇴근 기록 · 인건비 설정이 함께 지워지며 되돌릴 수 없습니다.\n\n" +
      "계속하려면 대회 ID를 정확히 입력하세요."
  );
  if (typed == null) return;
  if (String(typed).trim() !== id) {
    alert("대회 ID가 일치하지 않아 삭제하지 않았습니다.");
    return;
  }

  try {
    // 서버가 대회 문서와 모든 데이터를 한 번에 지운다(빠르고 탭을 닫아도 계속됨). 서버 호출이 안 되면
    // 예전처럼 브라우저가 지운다 — 하위 데이터를 먼저, 대회 문서는 마지막에(중간 실패 시 목록에서만 사라지지 않게).
    const server = await purgeTournamentOnServer(id);
    if (server.denied) {
      alert("시스템 관리자만 대회를 삭제할 수 있습니다.");
      return;
    }
    let purge = { deleted: server.deleted || 0, failed: [] };
    if (!server.ok) {
      purge = await purgeTournamentData(id);
      if (purge.failed.length) {
        alert(
          `일부 데이터를 지우지 못해 대회 삭제를 중단했습니다: ${purge.failed.join(", ")}\n` +
            "잠시 후 다시 시도해 주세요. (이미 지운 데이터는 복구되지 않습니다)"
        );
        return;
      }
      await deleteDoc(doc(db, "tournaments", id));
    }
    const revoked = await stripDeletedTournamentFromUsers(id);

    removeHubTournamentFromCache(id);
    renderTournaments(hubState.tournamentsCache, hubState.currentUserProfile, hubState.currentUser);

    if (
      getIsAdminUser(hubState.currentUser, hubState.currentUserProfile) &&
      hubRefs.adminModal?.classList.contains("show")
    ) {
      populateTournamentSelect();
      renderAdminUserList();
    }

    alert(
      `대회와 관련 데이터 ${purge.deleted}건을 삭제했습니다.` +
        (revoked > 0 ? ` (직접 허용 ${revoked}명 해제)` : "")
    );
  } catch (err) {
    console.error(err);
    alert("대회 삭제에 실패했습니다.");
  }
}

/** 삭제된 대회의 직접 허용을 유저 문서에서 제거 — 남겨두면 rules 상 전 대회 운영 권한이 유지됨 */
async function stripDeletedTournamentFromUsers(tournamentId) {
  const lowerId = String(tournamentId || "").trim().toLowerCase();
  if (!lowerId) return 0;
  const snap = await getDocs(collection(db, "users"));
  let fixed = 0;
  await Promise.all(
    snap.docs.map((d) => {
      const data = d.data() || {};
      const prevAllowed = sanitizeAllowedEvents(data.allowedEvents);
      const prevOps = Array.isArray(data.opsTournamentIds) ? data.opsTournamentIds : [];
      const nextAllowed = Object.fromEntries(
        Object.entries(prevAllowed).filter(([k]) => k.toLowerCase() !== lowerId)
      );
      const opsHit = prevOps.some((x) => String(x || "").trim().toLowerCase() === lowerId);
      if (Object.keys(nextAllowed).length === Object.keys(prevAllowed).length && !opsHit) {
        return null;
      }
      const updates = {
        allowedEvents: nextAllowed,
        opsTournamentIds: buildOpsTournamentIds(nextAllowed),
        role: resolveDirectOpsRole(data.email, nextAllowed)
      };
      return updateDoc(d.ref, updates)
        .then(() => {
          fixed += 1;
          const cached = hubState.usersCache.find((u) => u.uid === d.id);
          if (cached) {
            cached.allowedEvents = nextAllowed;
            cached._rawAllowedEvents = { ...nextAllowed };
            cached._rawOpsTournamentIds = updates.opsTournamentIds;
            cached.role = updates.role;
            cached._rawRole = updates.role;
          }
        })
        .catch((err) => console.warn("[stripDeletedTournamentFromUsers]", d.id, err?.code || err));
    })
  );
  return fixed;
}

