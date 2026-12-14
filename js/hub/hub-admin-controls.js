/** 허브 관리자·프로필 버튼과 모달 연결 — hub/main.js 에서 분리 */
import { auth } from "../firebase.js";
import { logout } from "../auth.js";
import { normalizeUserProfile } from "../shared/auth-helpers.js";
import { readLoginProfileCache } from "../shared/login-profile-cache.js";
import { getIsAdminUser } from "./hub-helpers.js";
import { closeModal, openModal } from "../shared/dom-utils.js";
import { armFirestoreStallWatchdog, showFirestoreStallBanner } from "../shared/firestore-stall-recovery.js";
import { hubRefs } from "./hub-dom-refs.js";
import { hubState } from "./hub-state.js";
import {
  applyAdminBulkSelectAll,
  clearAdminBulkSelection,
  closeUserManageModal,
  populateTournamentSelect,
  releaseStuckHubAdminAction,
  renderAdminUserList,
  renderUserManageModal,
  requireAdminManageContext,
  resetTournamentForm,
  runAdminAction,
  syncAdminBulkSelectAllCheckbox,
  syncSelectedTournamentForm
} from "./hub-admin-ui.js";
import {
  bindUsersRealtime,
  disposeUsersRealtime,
  healNonAdminUsersToBasic,
  loadAllUsers,
  loadTournaments,
  prefetchHubUsersCache,
  refreshHubUsersFromServer,
  seedHubUsersFromSessionCache
} from "./hub-loaders-realtime.js";
import { saveNickname } from "./hub-profile.js";
import {
  assignEventCodeToUser,
  bulkAssignEventCodesToUsers,
  bulkRemoveUserCodes,
  deleteTournamentCurrent,
  grantEventDirectly,
  removeUserCode,
  revokeEventDirectly,
  saveTournament,
  showUserCode
} from "./hub-admin-firestore.js";

/** 허브 관리자·프로필 버튼과 모달 연결 — main.js 최상위에서 분리 (실행 순서는 같음) */
export function wireHubAdminControls() {
  const {
    logoutBtn,
    profileBtn,
    adminBtn,
    profileModal,
    closeProfileBtn,
    saveProfileBtn,
    adminModal,
    closeAdminBtn,
    newTournamentBtn,
    saveTournamentBtn,
    deleteTournamentBtn,
    adminEventSelect,
    adminSearchInput,
    adminBulkSelectAll,
    adminBulkAssignCodeBtn,
    adminBulkRemoveCodeBtn,
    adminResetBasicRolesBtn,
    adminUserList,
    closeUserManageBtn,
    closeUserManageFooterBtn,
    manageAllowBtn,
    manageRevokeBtn,
    manageAssignCodeBtn,
    manageRemoveCodeBtn,
    manageViewCodeBtn,
    userManageModal
  } = hubRefs;

  logoutBtn?.addEventListener("click", async () => {
    try {
      await logout();
    } catch (err) {
      console.error(err);
      alert("로그아웃에 실패했습니다.");
    }
  });

  profileBtn?.addEventListener("click", () => {
    const user = hubState.currentUser ?? auth.currentUser;
    if (!user) {
      alert("로그인을 확인하는 중입니다. 잠시 후 다시 시도해 주세요.");
      return;
    }

    const profile =
      hubState.currentUserProfile ||
      readLoginProfileCache(user.uid) ||
      normalizeUserProfile({ email: user.email || "" }, user.email || "");
    hubState.currentUserProfile = profile;

    if (hubRefs.profileEmail) hubRefs.profileEmail.value = user.email || "";
    if (hubRefs.profileNickname) hubRefs.profileNickname.value = profile.nickname || "";
    if (hubRefs.profileAccessCode) hubRefs.profileAccessCode.value = profile.accessCode || "";
    openModal(hubRefs.profileModal);
  });

  adminBtn?.addEventListener("click", () => {
    releaseStuckHubAdminAction();
    if (!getIsAdminUser(hubState.currentUser, hubState.currentUserProfile)) {
      alert("Access Manage는 시스템 admin 계정만 사용할 수 있습니다.");
      return;
    }

    if (adminSearchInput) adminSearchInput.value = "";
    clearAdminBulkSelection();
    seedHubUsersFromSessionCache();
    openModal(adminModal);
    populateTournamentSelect();
    bindUsersRealtime();
    renderAdminUserList();

    void Promise.all([
      hubState.tournamentsCache.length ? Promise.resolve() : loadTournaments(),
      hubState.usersCache.length
        ? prefetchHubUsersCache()
        : loadAllUsers({ forceServer: false })
    ]).then(() => {
      populateTournamentSelect();
      renderAdminUserList();
    });

    void refreshHubUsersFromServer();

    // 캐시 멈춤(hang)으로 유저 목록이 영영 안 뜨면 복구 배너 안내
    armFirestoreStallWatchdog({
      timeoutMs: 12000,
      dataReady: () => hubState.usersCache.length > 0 || hubState.usersLoading === false,
      onStall: () =>
        showFirestoreStallBanner(
          "유저 목록을 불러오지 못했습니다(연결 지연). 연결 새로고침을 눌러 주세요."
        )
    });
  });

  closeProfileBtn?.addEventListener("click", () => closeModal(profileModal));
  saveProfileBtn?.addEventListener("click", saveNickname);

  closeAdminBtn?.addEventListener("click", () => {
    clearAdminBulkSelection();
    disposeUsersRealtime();
    closeModal(adminModal);
  });

  newTournamentBtn?.addEventListener("click", () => {
    resetTournamentForm();
    hubRefs.adminTournamentId?.focus();
  });

  saveTournamentBtn?.addEventListener("click", () => {
    void runAdminAction(saveTournament);
  });
  deleteTournamentBtn?.addEventListener("click", () => {
    void runAdminAction(deleteTournamentCurrent);
  });

  adminEventSelect?.addEventListener("change", () => {
    syncSelectedTournamentForm();
    clearAdminBulkSelection();
    renderAdminUserList();

    if (hubState.selectedManageUid) {
      renderUserManageModal(hubState.selectedManageUid);
    }
  });

  adminSearchInput?.addEventListener("input", renderAdminUserList);

  adminUserList?.addEventListener("change", (e) => {
    const cb = e.target.closest(".admin-user-cb");
    if (!cb) return;
    const uid = String(cb.dataset.uid || "").trim();
    if (!uid) return;
    if (cb.checked) hubState.adminBulkSelectedUids.add(uid);
    else hubState.adminBulkSelectedUids.delete(uid);
    syncAdminBulkSelectAllCheckbox();
  });

  adminUserList?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-action]");
    if (!btn) return;

    const action = btn.dataset.action;
    const uid = btn.dataset.uid;

    if (action === "openManage" && uid) {
      renderUserManageModal(uid);
    }
  });

  adminBulkSelectAll?.addEventListener("change", () => {
    applyAdminBulkSelectAll(!!adminBulkSelectAll?.checked);
  });

  adminBulkAssignCodeBtn?.addEventListener("click", async () => {
    const eventId = String(hubRefs.adminEventSelect?.value || "").trim();
    if (!eventId) {
      alert("대회를 먼저 선택해 주세요.");
      return;
    }
    const uids = [...hubState.adminBulkSelectedUids];
    if (!uids.length) {
      alert("먼저 유저를 선택해 주세요.");
      return;
    }
    await runAdminAction(async () => {
      await bulkAssignEventCodesToUsers(uids, eventId);
    });
  });

  adminBulkRemoveCodeBtn?.addEventListener("click", async () => {
    const uids = [...hubState.adminBulkSelectedUids];
    if (!uids.length) {
      alert("먼저 유저를 선택해 주세요.");
      return;
    }
    await runAdminAction(async () => {
      await bulkRemoveUserCodes(uids);
    });
  });

  adminResetBasicRolesBtn?.addEventListener("click", async () => {
    if (!getIsAdminUser(hubState.currentUser, hubState.currentUserProfile)) {
      alert("역할 정리는 시스템 admin 계정만 가능합니다.");
      return;
    }
    const ok = window.confirm(
      "시스템 admin(sunyeon9501@gmail.com)을 제외한 모든 유저의 role을 user로, 직접 허용(allowedEvents)을 비웁니다.\n운영 권한이 필요한 유저는 이후「직접 허용」으로 다시 부여해야 합니다.\n계속할까요?"
    );
    if (!ok) return;
    await runAdminAction(async () => {
      hubState.usersRoleHealDone = false;
      const { fixed } = await healNonAdminUsersToBasic(hubState.usersCache, {
        stripAllowedEvents: true
      });
      hubState.usersRoleHealDone = true;
      renderAdminUserList();
      alert(fixed > 0 ? `${fixed}명을 기본 user로 정리했습니다.` : "정리할 유저가 없습니다.");
    });
  });

  hubRefs.profileModal?.addEventListener("click", (e) => {
    if (e.target === hubRefs.profileModal) closeModal(hubRefs.profileModal);
  });

  adminModal?.addEventListener("click", (e) => {
    if (e.target === adminModal) {
      clearAdminBulkSelection();
      disposeUsersRealtime();
      closeModal(adminModal);
    }
  });

  closeUserManageBtn?.addEventListener("click", closeUserManageModal);
  closeUserManageFooterBtn?.addEventListener("click", closeUserManageModal);

  manageAllowBtn?.addEventListener("click", async () => {
    await runAdminAction(async () => {
      const ctx = requireAdminManageContext();
      if (!ctx) return;
      await grantEventDirectly(ctx.uid, ctx.eventId);
      renderUserManageModal(ctx.uid);
    });
  });

  manageRevokeBtn?.addEventListener("click", async () => {
    await runAdminAction(async () => {
      const ctx = requireAdminManageContext();
      if (!ctx) return;
      await revokeEventDirectly(ctx.uid, ctx.eventId);
      renderUserManageModal(ctx.uid);
    });
  });

  manageAssignCodeBtn?.addEventListener("click", async () => {
    await runAdminAction(async () => {
      const ctx = requireAdminManageContext();
      if (!ctx) return;
      await assignEventCodeToUser(ctx.uid, ctx.eventId);
      renderUserManageModal(ctx.uid);
    });
  });

  manageRemoveCodeBtn?.addEventListener("click", async () => {
    const ctx = requireAdminManageContext();
    if (!ctx) return;

    const ok = confirm("이 유저의 코드를 제거할까요?");
    if (!ok) return;

    await runAdminAction(async () => {
      await removeUserCode(ctx.uid);
      renderUserManageModal(ctx.uid);
    });
  });

  manageViewCodeBtn?.addEventListener("click", () => {
    const ctx = requireAdminManageContext({ requireEvent: false });
    if (!ctx) return;
    showUserCode(ctx.uid);
  });

  userManageModal?.addEventListener("click", (e) => {
    if (e.target === userManageModal) closeUserManageModal();
  });
}
