/** 통합 배치도 실시간 — 다른 관리자의 변경을 다시 그릴지 판단하는 지문 (realtime.js 에서 분리) */


/**
 * 다른 관리자의 변경을 화면에 다시 그릴지 판단하는 지문 — 예전엔 일부 필드만 골라 비교해서
 * Seat 위치(x·y)·이벤트 카드·즉시확인·근무 전(preShift) 같은 변경이 다른 관리자 화면에 안 보였다
 * (2026-12-12). 이제 문서 전체를 비교한다(키 순서 무관).
 */
function stableDocFingerprint(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (typeof value.toMillis === "function") return String(value.toMillis());
  if (Array.isArray(value)) return `[${value.map(stableDocFingerprint).join(",")}]`;
  return `{${Object.keys(value)
    .sort()
    .map((k) => `${k}:${stableDocFingerprint(value[k])}`)
    .join(",")}}`;
}

export function globalSeatsUiFingerprint(seats = []) {
  return (seats || []).map(stableDocFingerprint).join("|");
}

export function globalWaitingUiFingerprint(arr = []) {
  return (arr || []).map(stableDocFingerprint).join("|");
}

export function attendanceWaitingUiFingerprint(rows = []) {
  return (rows || [])
    .map((row) =>
      [
        String(row?.uid || "").trim(),
        String(row?.status || "").trim(),
        Number(row?.statusChangedAt || row?.checkedInAt || 0) || 0,
        Number(row?.checkedOutAt || 0) || 0
      ].join(":")
    )
    .sort()
    .join("|");
}
