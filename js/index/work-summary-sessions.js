/** 딜러 근무 합계 창 — 근무 구간 시각 고치기·삭제·추가 (관리자) (dealer-attendance-work-summary-ui.js 에서 분리) */
import { openDatetimeScrollPicker } from "../shared/datetime-scroll-picker.js";
import { IX } from "./state.js";
import { formatDatetimeKorean, getNowMs } from "./dealer-attendance-format.js";
import {
  addUserWorkSession,
  adjustMyWorkSession,
  adjustUserWorkSession,
  deleteUserWorkSession
} from "./dealer-attendance-adjust-session.js";
import { loadDealerAttendanceOnce } from "./dealer-attendance-load-once.js";
import { scheduleRenderDealerOps } from "./dealer-attendance-render.js";
import {
  LOG_RETENTION_MS,
  canEditWorkSummarySessions,
  getWorkSummaryContext,
  getWorkSummarySessionsForPay,
  loadAttendanceLogsForUid,
  mergeAttendanceLogs,
  withTimeout
} from "./work-summary-data.js";
import { renderWorkSummaryModal } from "./dealer-attendance-work-summary-ui.js";

async function applyWorkSummarySessionTime(row, field, pickedMs) {
  // 아래 가드들은 예전엔 그냥 조용히 return 해서, 실패해도 사용자 눈에는 "확인을 눌러도
  // 아무 반응이 없다"로만 보였다. 원인을 바로 알 수 있도록 실패 사유를 alert 로 보여준다.
  if (!canEditWorkSummarySessions()) {
    alert("근무 시간을 수정할 권한이 없습니다. 새로고침 후 다시 시도해 주세요.");
    return;
  }
  if (!row || !Number.isFinite(pickedMs) || pickedMs <= 0) {
    alert("선택한 시각을 읽지 못했습니다. 다시 시도해 주세요.");
    return;
  }

  const ctx = getWorkSummaryContext();
  if (!ctx?.uid) {
    alert("사용자 정보를 확인하지 못했습니다. 창을 닫고 다시 열어 주세요.");
    return;
  }

  const isOpen = row.dataset.open === "1";
  const previousStartMs = Number(row.dataset.prevStart || 0);
  const previousEndMs = Number(row.dataset.prevEnd || 0);
  const newStartMs = field === "start" ? pickedMs : previousStartMs;
  const newEndMs = field === "end" ? pickedMs : previousEndMs;

  const sessionArgs = {
    sessionKey: row.dataset.sessionKey || "",
    previousStartMs,
    previousEndMs,
    newStartMs,
    newEndMs,
    isOpen
  };

  const previousMs = field === "start" ? previousStartMs : previousEndMs;

  try {
    const result = ctx.isAdminTarget
      ? await adjustUserWorkSession({
          targetUid: ctx.uid,
          targetNickname: ctx.nickname,
          ...sessionArgs
        })
      : await adjustMyWorkSession(sessionArgs);

    if (!result?.ok) {
      // adjust*WorkSession 내부에서 이미 alert 를 띄운 실패(권한 없음/유효성 검증 등)와
      // canAdjustAttendanceTimes() 처럼 조용히 fail() 만 반환하는 경우를 구분해 보여준다.
      alert("근무 시간 수정에 실패했습니다. (권한 확인 또는 잠시 후 다시 시도)");
      return;
    }

    if (!result.log && pickedMs !== previousMs) {
      alert("선택한 시간이 반영되지 않았습니다. 다시 시도해 주세요.");
      return;
    }

    if (result.log) {
      mergeAttendanceLogs([result.log]);
    }

    if (result.attendancePatched) {
      await loadDealerAttendanceOnce();
      scheduleRenderDealerOps();
    }

    const logs = await withTimeout(loadAttendanceLogsForUid(ctx.uid), 8000);
    if (Array.isArray(logs)) {
      mergeAttendanceLogs(logs);
    } else {
      console.warn("applyWorkSummarySessionTime: 로그 재조회 실패/타임아웃 — 방금 반영한 로그만 반영된 상태일 수 있습니다.");
    }

    if (IX.workSummaryModal?.classList.contains("show")) {
      renderWorkSummaryModal();
    }
  } catch (err) {
    // 이전에는 여기서 예외가 나면 아무 알림 없이 그냥 실패했다 — 콘솔에만 남고
    // 사용자에게는 "확인을 눌러도 반응이 없는" 것처럼 보였다.
    console.error("applyWorkSummarySessionTime error:", err);
    alert("근무 시간 수정 중 오류가 발생했습니다. 콘솔 로그를 확인해 주세요.");
  }
}

export async function handleWorkSummarySessionPickerClick(e) {
  if (!canEditWorkSummarySessions()) return;

  const btn = e.target.closest("[data-session-picker]");
  if (!btn) return;

  const row = btn.closest("[data-session-key]");
  if (!row) return;

  const field = String(btn.getAttribute("data-session-picker") || "").trim();
  if (field !== "start" && field !== "end") return;

  const previousStartMs = Number(row.dataset.prevStart || 0);
  const previousEndMs = Number(row.dataset.prevEnd || 0);
  const now = getNowMs();
  const minMs = now - LOG_RETENTION_MS;
  const initialMs =
    field === "start"
      ? previousStartMs > 0
        ? previousStartMs
        : now
      : previousEndMs > 0
        ? previousEndMs
        : now;

  const pickedMs = await openDatetimeScrollPicker({
    initialMs,
    minMs,
    maxMs: now,
    title: field === "start" ? "시작 시각" : "종료 시각"
  });

  if (pickedMs == null) return;
  await applyWorkSummarySessionTime(row, field, pickedMs);
}

export async function handleWorkSummarySessionDelete(row) {
  if (!canEditWorkSummarySessions()) return;
  if (!row) return;

  const ctx = getWorkSummaryContext();
  if (!ctx?.uid) return;

  const sessions = getWorkSummarySessionsForPay();
  if (sessions.length < 2) return;

  const isOpen = row.dataset.open === "1";
  if (isOpen) {
    alert("진행 중인 근무 구간은 삭제할 수 없습니다.");
    return;
  }

  const previousStartMs = Number(row.dataset.prevStart || 0);
  const previousEndMs = Number(row.dataset.prevEnd || 0);
  if (!previousStartMs || !previousEndMs) return;

  const startLabel = formatDatetimeKorean(previousStartMs);
  const endLabel = formatDatetimeKorean(previousEndMs);
  if (
    !confirm(
      `${startLabel} ~ ${endLabel}\n\n이 근무 구간을 삭제할까요?\n(운영 로그에 기록되며 집계에서 제외됩니다.)`
    )
  ) {
    return;
  }

  const result = await deleteUserWorkSession({
    targetUid: ctx.uid,
    targetNickname: ctx.nickname,
    sessionKey: row.dataset.sessionKey || "",
    previousStartMs,
    previousEndMs,
    isOpen
  });

  if (!result?.ok) {
    alert("근무 구간 삭제에 실패했습니다.");
    return;
  }

  if (result.log) {
    mergeAttendanceLogs([result.log]);
  }

  const logs = await withTimeout(loadAttendanceLogsForUid(ctx.uid), 8000);
  if (Array.isArray(logs)) {
    mergeAttendanceLogs(logs);
  }

  if (IX.workSummaryModal?.classList.contains("show")) {
    renderWorkSummaryModal();
  }
}

/**
 * 관리자 전용 — 퇴근을 안 누르고 다음 운영일로 넘어가는 등의 이유로 근무합계에
 * 반영되지 못한 날짜를 시작~종료 시각을 직접 골라 근무 구간으로 보충한다.
 */
export async function handleWorkSummarySessionAdd() {
  if (!canEditWorkSummarySessions()) return;

  const ctx = getWorkSummaryContext();
  if (!ctx?.uid) {
    alert("사용자 정보를 확인하지 못했습니다. 창을 닫고 다시 열어 주세요.");
    return;
  }

  const now = getNowMs();
  const minMs = now - LOG_RETENTION_MS;

  const startMs = await openDatetimeScrollPicker({
    initialMs: now,
    minMs,
    maxMs: now,
    title: "추가할 근무 시작 시각"
  });
  if (startMs == null) return;

  const endMs = await openDatetimeScrollPicker({
    initialMs: now,
    minMs: startMs,
    maxMs: now,
    title: "추가할 근무 종료 시각"
  });
  if (endMs == null) return;

  if (!(endMs > startMs)) {
    alert("종료 시각은 시작 시각보다 이후여야 합니다.");
    return;
  }

  try {
    const result = await addUserWorkSession({
      targetUid: ctx.uid,
      targetNickname: ctx.nickname,
      startMs,
      endMs
    });

    if (!result?.ok) {
      alert("근무 구간 추가에 실패했습니다. (권한 확인 또는 잠시 후 다시 시도)");
      return;
    }

    if (result.log) {
      mergeAttendanceLogs([result.log]);
    }

    const logs = await withTimeout(loadAttendanceLogsForUid(ctx.uid), 8000);
    if (Array.isArray(logs)) {
      mergeAttendanceLogs(logs);
    }

    if (IX.workSummaryModal?.classList.contains("show")) {
      renderWorkSummaryModal();
    }
  } catch (err) {
    console.error("handleWorkSummarySessionAdd error:", err);
    alert("근무 구간 추가 중 오류가 발생했습니다. 콘솔 로그를 확인해 주세요.");
  }
}
