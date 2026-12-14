/** 허브 관리자 — 사용자별 대회 권한 주기·빼기, 코드 일괄 지정·삭제 — hub-admin-firestore.js 에서 분리 */
import { doc, getDoc, updateDoc } from "https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js";
import { pickUnusedLayoutAccentColor } from "../shared/layout-operator-colors.js";
import { db } from "../firebase.js";
import { isAdminEmail } from "../app_config.js";
import {
  hasAnyDirectEventAllow,
  hasDirectEventAllowFor,
  resolveDirectOpsRole,
  sanitizeAllowedEvents
} from "../shared/auth-helpers.js";
import { buildOpsProfilePatch, syncLoginCacheForOpsProfile } from "../shared/tournament-ops-access.js";
import { clearOpsSessionSnapshot } from "../shared/login-profile-cache.js";
import { cleanupUserFromLayoutState } from "./layout-cleanup.js";
import { clearOperatorPickForUid } from "../global-layout/waiting-picks.js";
import { hubState } from "./hub-state.js";
import { hubRefs } from "./hub-dom-refs.js";
import { scheduleHubTournamentsRender } from "./hub-realtime-ui.js";
import {
  getTournamentById,
  renderAdminUserList,
  syncAdminBulkSelectAllCheckbox,
  userStillHasAccessToSelectedEvent
} from "./hub-admin-ui.js";
import { renderTournaments } from "./hub-tournament-list.js";
import { buildOpsTournamentIds, collectTargetUidsForEmail, requireHubSystemAdmin } from "./hub-admin-helpers.js";

export async function grantEventDirectly(uid, eventId) {
  if (!requireHubSystemAdmin("직접 허용")) return;
  if (!uid) {
    alert("관리할 유저를 선택해 주세요.");
    return;
  }
  if (!eventId) {
    alert("대회를 먼저 선택해 주세요.");
    return;
  }
  if (!getTournamentById(eventId)) {
    alert("유효한 대회를 먼저 선택해주세요.");
    return;
  }

  try {
    const cacheUser = hubState.usersCache.find((u) => u.uid === uid);
    const email = String(cacheUser?.email || "").trim();
    const targetUids = await collectTargetUidsForEmail(uid, email);

    const layoutAccentColor =
      String(cacheUser?.layoutAccentColor || "").trim() ||
      pickUnusedLayoutAccentColor(hubState.usersCache, uid);

    for (const targetUid of targetUids) {
      const userRef = doc(db, "users", targetUid);
      const userSnap = await getDoc(userRef);
      const prev = userSnap.exists() ? userSnap.data() || {} : {};
      const mail = String(prev.email || email || "").trim();
      const accent =
        String(prev.layoutAccentColor || "").trim() || layoutAccentColor;

      const nextAllowed = sanitizeAllowedEvents({
        ...(prev.allowedEvents || {}),
        [eventId]: true
      });
      const opsTournamentIds = buildOpsTournamentIds(nextAllowed);
      const role = "admin";

      await updateDoc(userRef, {
        email: mail || email || prev.email || "",
        role,
        layoutAccentColor: accent,
        allowedEvents: nextAllowed,
        opsTournamentIds
      });

      const user = hubState.usersCache.find((u) => u.uid === targetUid);
      if (user) {
        user.role = role;
        user.layoutAccentColor = accent;
        user.allowedEvents = nextAllowed;
        user._rawAllowedEvents = { ...nextAllowed };
      }
    }

    if (hubState.currentUser?.uid && targetUids.has(hubState.currentUser.uid)) {
      const selfAllowed = sanitizeAllowedEvents({
        ...(hubState.currentUserProfile?.allowedEvents || {}),
        [eventId]: true
      });
      hubState.currentUserProfile = buildOpsProfilePatch(
        {
          ...(hubState.currentUserProfile || {}),
          layoutAccentColor:
            hubState.currentUserProfile?.layoutAccentColor || layoutAccentColor
        },
        hubState.currentUser?.email || "",
        selfAllowed
      );
      syncLoginCacheForOpsProfile(hubState.currentUser.uid, hubState.currentUserProfile);
      renderTournaments(hubState.tournamentsCache, hubState.currentUserProfile, hubState.currentUser);
    }

    renderAdminUserList();
    const extra =
      targetUids.size > 1
        ? `\n(같은 이메일 계정 ${targetUids.size}건 모두 반영)`
        : "";
    alert(
      `직접 허용되었습니다. 해당 유저는 admin과 동일하게 배치·통합배치도·대회 관리를 할 수 있습니다.${extra}`
    );
  } catch (err) {
    console.error(err);
    alert("직접 허용 저장에 실패했습니다.");
  }
}

export async function revokeEventDirectly(uid, eventId) {
  if (!requireHubSystemAdmin("허용 해제")) return;
  if (!uid) {
    alert("관리할 유저를 선택해 주세요.");
    return;
  }
  if (!eventId) {
    alert("대회를 먼저 선택해 주세요.");
    return;
  }
  const tournament = getTournamentById(eventId);
  if (!tournament) {
    alert("유효한 대회를 먼저 선택해주세요.");
    return;
  }

  try {
    const seedUser = hubState.usersCache.find((u) => u.uid === uid);
    const email = String(seedUser?.email || "").trim();
    const targetUids = await collectTargetUidsForEmail(uid, email);

    let cleaned = { waitingRemoved: 0, seatRemoved: 0 };

    for (const targetUid of targetUids) {
      const user = hubState.usersCache.find((u) => u.uid === targetUid);
      // 캐시에 없는 같은 이메일 계정이면 {} 로 덮어써 다른 대회 허용까지 지워지던 문제 — 서버 문서 기준
      const userSnap = await getDoc(doc(db, "users", targetUid));
      const prevAllowed = sanitizeAllowedEvents(
        userSnap.exists()
          ? userSnap.data()?.allowedEvents
          : user?._rawAllowedEvents ?? user?.allowedEvents
      );
      const nextAllowed = { ...prevAllowed };
      const lowerId = eventId.toLowerCase();
      for (const key of Object.keys(nextAllowed)) {
        if (key.toLowerCase() === lowerId) delete nextAllowed[key];
      }

      const updates = {
        allowedEvents: nextAllowed,
        opsTournamentIds: buildOpsTournamentIds(nextAllowed),
        role: resolveDirectOpsRole(email, nextAllowed)
      };

      await updateDoc(doc(db, "users", targetUid), updates);

      if (user) {
        user.allowedEvents = nextAllowed;
        user._rawAllowedEvents = { ...nextAllowed };
        user._rawOpsTournamentIds = updates.opsTournamentIds;
        user.role = updates.role;
        user._rawRole = updates.role;
      }

      if (hubState.currentUser?.uid === targetUid) {
        hubState.currentUserProfile = buildOpsProfilePatch(
          hubState.currentUserProfile || {},
          email,
          nextAllowed
        );
        syncLoginCacheForOpsProfile(hubState.currentUser.uid, hubState.currentUserProfile);
        if (!hasAnyDirectEventAllow(nextAllowed)) clearOpsSessionSnapshot();
        scheduleHubTournamentsRender();
      }

      const requiredCode = String(tournament.requiredCode || "").trim();
      const userCode = String(user?.accessCode || "").trim();
      const stillAllowed =
        isAdminEmail(email) ||
        hasDirectEventAllowFor(nextAllowed, eventId) ||
        (userCode && requiredCode && userCode === requiredCode);

      if (user && !stillAllowed) {
        const one = await cleanupUserFromLayoutState(user, eventId);
        cleaned.waitingRemoved += one.waitingRemoved;
        cleaned.seatRemoved += one.seatRemoved;
        await clearOperatorPickForUid(targetUid);
      }
    }

    renderAdminUserList();

    if (cleaned.waitingRemoved > 0 || cleaned.seatRemoved > 0) {
      alert(
        `직접 허용이 해제되었고, 대기 ${cleaned.waitingRemoved}건 / 좌석 ${cleaned.seatRemoved}건 정리되었습니다.`
      );
    } else {
      alert("직접 허용이 해제되었습니다.");
    }
  } catch (err) {
    console.error(err);
    alert("허용 해제에 실패했습니다.");
  }
}

export async function assignEventCodeToUser(uid, eventId, options = {}) {
  const silent = options.silent === true;
  const skipRender = options.skipRender === true;
  if (!requireHubSystemAdmin("유저 코드 부여")) return { ok: false };
  if (!uid || !eventId) return { ok: false };

  try {
    const tournament = getTournamentById(eventId);
    if (!tournament) {
      if (!silent) alert("유효한 대회를 먼저 선택해주세요.");
      return { ok: false };
    }
    const requiredCode = String(tournament?.requiredCode || "").trim();

    if (!requiredCode) {
      if (!silent) alert("선택한 대회에 설정된 코드가 없습니다.");
      return { ok: false };
    }

    await updateDoc(doc(db, "users", uid), {
      accessCode: requiredCode
    });

    const user = hubState.usersCache.find((u) => u.uid === uid);
    if (user) {
      user.accessCode = requiredCode;
    }

    if (!skipRender) {
      renderAdminUserList();
      syncAdminBulkSelectAllCheckbox();
    }
    if (!silent) alert(`유저 코드가 부여되었습니다: ${requiredCode}`);
    return { ok: true };
  } catch (err) {
    console.error(err);
    if (!silent) alert("유저 코드 부여에 실패했습니다.");
    return { ok: false };
  }
}

export async function removeUserCode(uid, options = {}) {
  const silent = options.silent === true;
  const skipRender = options.skipRender === true;
  if (!requireHubSystemAdmin("유저 코드 제거")) return { ok: false };
  if (!uid) return { ok: false };

  try {
    await updateDoc(doc(db, "users", uid), {
      accessCode: ""
    });

    const user = hubState.usersCache.find((u) => u.uid === uid);
    if (user) {
      user.accessCode = "";
    }

    let cleaned = { waitingRemoved: 0, seatRemoved: 0 };
    const { adminEventSelect } = hubRefs;
    const selectedEventId = String(adminEventSelect?.value || "").trim();

    if (selectedEventId && user && !userStillHasAccessToSelectedEvent(user)) {
      cleaned = await cleanupUserFromLayoutState(user, selectedEventId);
    }

    if (!skipRender) {
      renderAdminUserList();
      syncAdminBulkSelectAllCheckbox();
    }

    if (!silent) {
      if (cleaned.waitingRemoved > 0 || cleaned.seatRemoved > 0) {
        alert(
          `유저 코드가 제거되었고, 대기 ${cleaned.waitingRemoved}건 / 좌석 ${cleaned.seatRemoved}건 정리되었습니다.`
        );
      } else {
        alert("유저 코드가 제거되었습니다.");
      }
    }
    return { ok: true, cleaned };
  } catch (err) {
    console.error(err);
    if (!silent) alert("유저 코드 제거에 실패했습니다.");
    return { ok: false };
  }
}

/** 체크된 유저들에 선택 대회의 공용 코드를 일괄 부여 */
export async function bulkAssignEventCodesToUsers(uids, eventId) {
  if (!requireHubSystemAdmin("일괄 코드 부여")) return;
  const uniq = [...new Set((uids || []).map((u) => String(u || "").trim()).filter(Boolean))];
  if (!uniq.length) {
    alert("먼저 유저를 선택해 주세요.");
    return;
  }
  const tournament = getTournamentById(eventId);
  const requiredCode = String(tournament?.requiredCode || "").trim();
  if (!tournament || !eventId) {
    alert("유효한 대회를 먼저 선택해주세요.");
    return;
  }
  if (!requiredCode) {
    alert("선택한 대회에 설정된 공용 코드가 없습니다. 대회 저장에서 코드를 넣어 주세요.");
    return;
  }

  let ok = 0;
  let fail = 0;
  for (const uid of uniq) {
    const r = await assignEventCodeToUser(uid, eventId, { silent: true, skipRender: true });
    if (r?.ok) ok += 1;
    else fail += 1;
  }

  renderAdminUserList();
  syncAdminBulkSelectAllCheckbox();

  alert(
    `${uniq.length}명 중 ${ok}명에게 코드「${requiredCode}」를 부여했습니다.` +
      (fail ? `\n(${fail}명은 건너뜀 또는 실패)` : "")
  );
}

/** 체크된 유저들의 접근 코드를 일괄 제거 */
export async function bulkRemoveUserCodes(uids) {
  if (!requireHubSystemAdmin("일괄 코드 제거")) return;
  const uniq = [...new Set((uids || []).map((u) => String(u || "").trim()).filter(Boolean))];
  if (!uniq.length) {
    alert("먼저 유저를 선택해 주세요.");
    return;
  }

  const okConfirm = confirm(`선택한 ${uniq.length}명의 코드를 제거할까요?`);
  if (!okConfirm) return;

  let ok = 0;
  let fail = 0;
  let totalWaiting = 0;
  let totalSeats = 0;

  for (const uid of uniq) {
    const r = await removeUserCode(uid, { silent: true, skipRender: true });
    if (r?.ok) {
      ok += 1;
      totalWaiting += r.cleaned?.waitingRemoved || 0;
      totalSeats += r.cleaned?.seatRemoved || 0;
    } else {
      fail += 1;
    }
  }

  renderAdminUserList();
  syncAdminBulkSelectAllCheckbox();

  let msg = `${uniq.length}명 중 ${ok}명의 코드를 제거했습니다.`;
  if (fail) msg += `\n(${fail}명 실패)`;
  if (totalWaiting > 0 || totalSeats > 0) {
    msg += `\n대기 ${totalWaiting}건 / 좌석 ${totalSeats}건 정리됨`;
  }
  alert(msg);
}

export function showUserCode(uid) {
  const user = hubState.usersCache.find((u) => u.uid === uid);
  if (!user) {
    alert("유저 정보를 찾을 수 없습니다.");
    return;
  }

  alert(`${user.nickname || "이름 없음"}\n접근 코드: ${user.accessCode || "없음"}`);
}
