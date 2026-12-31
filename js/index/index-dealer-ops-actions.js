/** index 딜러 운영 칸 — 내 출근·퇴근, 관리자 대리 퇴근 등 버튼 처리 — main.js 에서 분리 */
import { auth } from "../firebase.js";
import { canShowTournamentOpsUi } from "../shared/tournament-ops-access.js";
import { getTournamentId } from "./core-utils.js";
import { IX } from "./state.js";
import {
  forceAdminCheckedOut,
  forceSelfCheckedOut,
  getAdminAttendanceList,
  handleShowWorkSummaryClick,
  joinSharedWaitingOnCheckIn,
  loadDealerAttendanceOnce,
  openAdminWorkSummaryModal,
  prefetchCheckInContext,
  renderDealerOps,
  updateMyAttendanceStatus
} from "./dealer-attendance.js";
import { restoreAttendanceSnapshot, snapshotAttendanceEntry } from "./dealer-attendance-optimistic.js";
import { indexTournamentMeta } from "./index-page-helpers.js";
import { openSeatQrScanner } from "../shared/seat-qr-scanner.js";
import { handlePushNudgeClick } from "../shared/push-nudge.js";

let selfAttendanceActionInFlight = false;

const adminCheckoutInFlight = new Set();

/** 딜러 운영 칸 — 내 출근·퇴근, 관리자 대리 퇴근 등 버튼 처리 — wireIndexPageControls 에서 분리 */
export function bindDealerOpsActionEvents() {
  IX.dealerOpsMount?.addEventListener("click", async (e) => {
    try {
      const toggleBtn = e.target.closest("[data-dealer-toggle]");
      if (toggleBtn) {
        IX.dealerUiCollapsed = !IX.dealerUiCollapsed;
        renderDealerOps();
        return;
      }

      const user = auth.currentUser;
      const tid = getTournamentId();

      // 알림 꺼짐 안내 — 「알림 켜기」 / 「나중에」
      if (handlePushNudgeClick(e.target, user?.uid, () => renderDealerOps())) return;

      // QR 착석 확인 — 앱 안에서 테이블 QR 찍기
      if (e.target.closest("[data-seat-qr-scan]")) {
        openSeatQrScanner();
        return;
      }

      const selfBtn = e.target.closest("[data-self-action]");
      if (selfBtn && user) {
        const action = String(selfBtn.getAttribute("data-self-action") || "").trim();
        if (!action) return;
        // 빠른 연속 탭으로 출근/퇴근이 두 번 기록(로그 2건)되지 않게 처리 중엔 무시
        if (selfAttendanceActionInFlight) return;
        selfAttendanceActionInFlight = true;
        try {

        if (action === "waiting") {
          const checkInPrefetch = prefetchCheckInContext(user);
          if (typeof window.hanPitEnsureFreshBuild === "function") {
            const fresh = await window.hanPitEnsureFreshBuild().catch(() => true);
            if (!fresh) return;
          }

          const prevSnap = snapshotAttendanceEntry(tid, user.uid);
          try {
            await updateMyAttendanceStatus("waiting", { optimistic: true });
          } catch (err) {
            console.error("updateMyAttendanceStatus(waiting):", err);
            alert(
              String(err?.code || "") === "permission-denied"
                ? "출근 기록 저장 권한이 없습니다. 다시 로그인해 주세요."
                : "출근 기록 저장에 실패했습니다."
            );
            return;
          }

          const joinResult = await joinSharedWaitingOnCheckIn(user, checkInPrefetch);
          const ok = joinResult === true || joinResult?.ok === true;
          if (!ok) {
            restoreAttendanceSnapshot(tid, user.uid, prevSnap);
            void loadDealerAttendanceOnce();
            return;
          }
          void loadDealerAttendanceOnce();
          return;
        }

        if (action === "checked_out") {
          try {
            await forceSelfCheckedOut(user);
          } catch (err) {
            console.error("forceSelfCheckedOut:", err);
            alert("퇴근 처리에 실패했습니다. 잠시 후 다시 시도해 주세요.");
          }
          return;
        }
        } finally {
          selfAttendanceActionInFlight = false;
        }
      }

      const summaryBtn = e.target.closest("[data-show-work-summary]");
      if (summaryBtn && user) {
        handleShowWorkSummaryClick();
        return;
      }

      const canOps = canShowTournamentOpsUi(
        user?.email,
        IX.currentUserProfile,
        tid,
        indexTournamentMeta(),
        user?.uid
      );

      if (canOps) {
        const workSummaryAdminBtn = e.target.closest("[data-admin-work-summary]");
        if (workSummaryAdminBtn) {
          const uid = String(workSummaryAdminBtn.getAttribute("data-admin-uid") || "").trim();
          const nickname = String(workSummaryAdminBtn.getAttribute("data-admin-nickname") || "").trim();
          if (!uid) return;
          await openAdminWorkSummaryModal(uid, nickname);
          return;
        }

        const adminBtn = e.target.closest("[data-admin-action]");
        if (adminBtn) {
          const action = String(adminBtn.getAttribute("data-admin-action") || "").trim();
          const uid = String(adminBtn.getAttribute("data-admin-uid") || "").trim();

          if (!action || !uid) return;

          if (action === "checked_out") {
            const target = getAdminAttendanceList().find((item) => String(item.uid || "").trim() === uid);
            if (!target) {
              alert("해당 딜러를 찾을 수 없습니다.");
              return;
            }

            if (adminCheckoutInFlight.has(uid)) return;
            // 출근 기록이 없는 사람(출근 전) — 강제 퇴근은 한 번 확인
            if (String(target.status || "") === "off") {
              const who = String(target.nickname || target.name || target.email || "이 딜러").trim();
              if (!window.confirm(`${who} 님은 출근 기록이 없어요.\n그래도 퇴근 처리할까요? (앉아 있는 Seat·대기 목록에서도 빠집니다)`)) return;
            }
            adminCheckoutInFlight.add(uid);
            try {
              const ok = await forceAdminCheckedOut(target);
              if (!ok) return;
              void loadDealerAttendanceOnce();
            } catch (err) {
              console.error("forceAdminCheckedOut:", err);
              alert("퇴근 처리에 실패했습니다. 잠시 후 다시 시도해 주세요.");
            } finally {
              adminCheckoutInFlight.delete(uid);
            }
          }
        }
      }
    } catch (err) {
      console.error("dealerOps click error:", err);
    }
  });
}
