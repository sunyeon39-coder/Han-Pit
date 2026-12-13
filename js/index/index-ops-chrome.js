import { IX, refreshIndexDomRefs } from "./state.js";
import { getTournamentId } from "./core-utils.js";

/** index.html 인라인 스크립트가 첫 화면 전에 읽는 값 — 이 기기에서 이 대회 운영 권한이 확인된 적 있음 */
const OPS_HINT_PREFIX = "hanpit_index_ops_hint_v1_";
function writeIndexOpsHint(on) {
  const tid = getTournamentId();
  if (!tid) return;
  try {
    if (on) localStorage.setItem(OPS_HINT_PREFIX + tid, "1");
    else localStorage.removeItem(OPS_HINT_PREFIX + tid);
  } catch {
    /* ignore */
  }
}
import { wireWorkerCodeButtonOnce } from "./worker-code-manager.js";
import { wireDeletedCardHistoryRestoreOnce } from "./deleted-card-history-restore.js";

let indexOpsVerified = false;
let indexHadOps = false;

export function getIndexHadOps() {
  return indexHadOps;
}

export function isIndexOpsChromeVerified() {
  return indexOpsVerified;
}

export function resetIndexOpsChromeState() {
  writeIndexOpsHint(false);
  indexOpsVerified = false;
  indexHadOps = false;
}

/** 운영 UI(통합배치도·카드관리 등) 툴바 표시 — 딜러 운영 패널과 동기화 */
/**
 * 인증 복원 전 — 캐시상 운영 권한이 있으면 관리 버튼을 미리 보여 준다(늦게 튀어나와 상단이 밀리는 것 방지).
 * indexOpsVerified 는 건드리지 않아, 실제 확인 결과 권한이 없으면 syncIndexOpsToolbar(false) 가 다시 숨긴다.
 * 버튼만 보일 뿐 실제 동작·데이터는 로그인 후 서버 권한(Firestore rules)으로 막힌다.
 */
export function previewIndexOpsToolbar() {
  refreshIndexDomRefs();
  IX.seatMapOpenEditorBtn?.classList.remove("hidden");
  IX.eventAdminBtn?.classList.remove("hidden");
  IX.attendanceLogBtn?.classList.remove("hidden");
  IX.payrollTableBtn?.classList.remove("hidden");
  document.getElementById("workerCodeBtn")?.classList.remove("hidden");
}

export function syncIndexOpsToolbar(canOps) {
  refreshIndexDomRefs();
  indexHadOps = canOps === true;

  if (canOps) {
    if (!indexOpsVerified) writeIndexOpsHint(true);
    indexOpsVerified = true;
    IX.seatMapOpenEditorBtn?.classList.remove("hidden");
    IX.eventAdminBtn?.classList.remove("hidden");
    IX.attendanceLogBtn?.classList.remove("hidden");
    IX.payrollTableBtn?.classList.remove("hidden");
    document.getElementById("workerCodeBtn")?.classList.remove("hidden");
    wireWorkerCodeButtonOnce();
    wireDeletedCardHistoryRestoreOnce();
    if (IX.seatMapOpenEditorBtn) IX.seatMapOpenEditorBtn.dataset.canEdit = "1";
    return;
  }

  if (indexOpsVerified) return;

  IX.seatMapOpenEditorBtn?.classList.add("hidden");
  IX.eventAdminBtn?.classList.add("hidden");
  IX.attendanceLogBtn?.classList.add("hidden");
  IX.payrollTableBtn?.classList.add("hidden");
  document.getElementById("workerCodeBtn")?.classList.add("hidden");
  if (IX.seatMapOpenEditorBtn) IX.seatMapOpenEditorBtn.dataset.canEdit = "0";
}
