/**
 * 통합 배치도 화면 공유 상태 (단일 객체로 유지 → 모듈 간 순환 의존 최소화)
 */
export const GL = {
  tournamentId: "",
  urlEventId: "",
  urlBoxId: "",

  app: null,
  menuBtn: null,
  enablePushBtn: null,
  backBtn: null,
  canvasZoomBar: null,
  seatCountEl: null,
  assignedCountEl: null,
  waitingCountEl: null,
  blockedCountEl: null,
  pcPanel: null,
  panelContent: null,
  tabs: [],
  mobileSheet: null,
  mobileAddSeatBtn: null,
  mobileAddWaitingBtn: null,
  stopSeatWatch: null,
  stopWaitingWatch: null,
  stopOperatorPicksWatch: null,
  stopOperatorStagedWatch: null,
  stopAttendanceWatch: null,
  stopTopicWatch: null,
  topicBar: null,
  topicBarText: null,
  topicEditBtn: null,
  shiftRevealBanner: null,
  shiftRevealBannerText: null,

  currentTournament: null,
  /** tournaments/{id}.topicText — 상단 공지 배너 */
  topicText: "",
  /** tournaments/{id}.topicI18n — 서버가 만든 { src, ko, en, ja } */
  topicI18n: null,
  globalSeats: [],
  globalWaiting: [],
  /** global_waiting 을 서버에서 한 번이라도 받았는지 — 받기 전 기기 캐시(본인 행만 있을 수 있음)는 믿지 않는다 */
  globalWaitingServerSynced: false,
  /** realtime 스냅샷마다 증가 — getCurrentTournamentWaiting 캐시 무효화 */
  dataRevision: 0,
  /** 배치·비우기 동시 클릭 방지 */
  seatMutationInFlight: false,
  // 배치확인 일괄 처리 동안, 좌석별 실제 저장이 순서대로 하나씩 끝날 때마다 실시간
  // 리스너가 "그 좌석만" 다시 반영해 화면이 한 명씩 뚝뚝 끊겨 들어오는 것처럼 보이는 걸
  // 막는 카운터 — 0보다 크면 배치 전체가 끝날 때까지 실시간 반영을 미룬다(0으로 돌아오면
  // 마지막 스냅샷을 한 번에 재적용).
  batchSeatMutationDepth: 0,
  /** 대기 추가·삭제·BLOCK 중 realtime 덮어쓰기 방지 */
  waitingMutationInFlight: false,
  /** 로컬 변경 후 캐시 스냅샷 무시 시각(unix ms) */
  localMutationUntil: 0,
  /** admin 좌석 삭제 직후 자동 대기 복구 억제 시각(unix ms) */
  skipSeatRecoveryUntil: 0,
  /**
   * 방금 생성 요청을 보냈지만 아직 setDoc 이 끝나지 않은 seatId 모음.
   * realtime 스냅샷 병합(mergeGlobalSeatsFromSnapshot)에서, 이 목록에 있는 좌석은
   * 시간 기준 유예(RECENT_LOCAL_SEAT_MS)가 지났더라도 스냅샷에 아직 없다는 이유로
   * 지우지 않는다 — 네트워크가 느려 12초 안에 저장이 안 끝나면 캔버스에서
   * 좌석이 사라지는 문제를 막기 위함.
   */
  pendingLocalSeatIds: new Set(),
  attendanceWaiting: [],
  /** uid → dealer_attendance — 스왑·비우기 시 원래 joinedAt 복원용 */
  attendanceByUid: new Map(),
  /** 현재 대회 출석 문서 기준 퇴근·미출근 uid — global_waiting 유령 행 제거용 */
  attendanceInactiveUids: new Set(),
  attendanceCheckedOutUids: new Set(),
  /** dealer_attendance 1회 이상 반영 전에는 global_waiting 유령 행 숨김 */
  attendanceFilterReady: false,
  /** BLOCK 저장 확인 전까지 스냅샷·heal 이 덮어쓰지 못하게 하는 로컬 잠금 */
  pendingWaitingBlockByPerson: new Map(),

  selectedWaitingId: "",
  /** 다중 선택: Ctrl(Windows/Linux) 또는 ⌘(macOS) + 클릭으로 토글 */
  selectedSeatIds: new Set(),
  /**
   * "배치확인" 전 실수 방지용 임시 배치 — seatId → { waiting, stagedAt }.
   * 이 브라우저 세션에만 존재(Firestore에 아직 안 씀). "배치확인"을 눌러야
   * 실제 assignSelectedWaitingToSeat 이 실행돼 좌석에 반영된다.
   */
  pendingSeatAssignments: new Map(),

  isAdminUser: false,
  /** ensureGlobalLayoutOpsChrome 서버 통과 — 캐시만으로 ops UI 내리지 않음 */
  opsServerVerified: false,
  currentUser: null,
  /** users.layoutAccentColor — 직접 허용 시 Hub에서 부여 */
  layoutAccentColor: "#4DA3FF",
  /** tournaments/{tid}/global_waiting_meta/operatorPicks.operatorPicks */
  operatorPicks: {},
  /** 본인 좌석 강조용 (users 프로필 스냅샷) */
  userProfile: null,
  hasShownPermissionAlert: false,

  activeTab: "wait",
  dragState: null,
  suppressSeatClickUntil: 0,
  seatSortMode: "seat",
  /** PC 대기 패널 탭: "wait" | "block" */
  waitingViewMode: "wait",
  timerHandle: null,
  panelOpen: false,
  /** 최근 작업 undo stack (최신이 끝) */
  globalUndoStack: [],
  /** 되돌린 작업 redo stack (최신이 끝, 최대 undo 와 동일) */
  globalRedoStack: [],
  /** 하위 호환용 최신 undo 1건 캐시 */
  lastGlobalUndo: null,
  waitListScrollTop: 0,
  seatListScrollTop: 0,
  /** 모바일 카드 목록 스크롤 (전체 re-render 시 복원) */
  mobileListScrollTop: 0,
  lastSeatTapAt: 0,
  lastSeatTapId: "",

  /** PC 캔버스 패닝·줌 (우측 패널에 가린 영역 탐색) */
  canvasPanX: 0,
  canvasPanY: 0,
  canvasZoom: 1
};

export function initGlFromUrl() {
  const params = new URLSearchParams(location.search);
  GL.tournamentId = params.get("tournamentId") || sessionStorage.getItem("tournamentId") || "";
  GL.urlEventId = String(params.get("eventId") || "").trim();
  GL.urlBoxId = String(params.get("boxId") || "").trim();
}

export function initGlDomRefs() {
  GL.app = document.getElementById("app");
  GL.menuBtn = document.getElementById("menuBtn");
  GL.enablePushBtn = document.getElementById("enablePushBtn");
  GL.backBtn = document.getElementById("backBtn");
  GL.canvasZoomBar = document.getElementById("canvasZoomBar");
  GL.seatCountEl = document.getElementById("seatCount");
  GL.assignedCountEl = document.getElementById("assignedCount");
  GL.waitingCountEl = document.getElementById("waitingCount");
  GL.blockedCountEl = document.getElementById("blockedCount");
  GL.pcPanel = document.getElementById("pcPanel");
  GL.panelContent = document.getElementById("panelContent");
  GL.tabs = Array.from(document.querySelectorAll(".tab"));
  GL.mobileSheet = document.getElementById("mobileSheet");
  GL.mobileAddSeatBtn = document.getElementById("mobileAddSeat");
  GL.mobileAddWaitingBtn = document.getElementById("mobileAddWaiting");
  GL.topicBar = document.getElementById("topicBar");
  GL.topicBarText = document.getElementById("topicBarText");
  GL.topicEditBtn = document.getElementById("topicEditBtn");
  GL.shiftRevealBanner = document.getElementById("shiftRevealBanner");
  GL.shiftRevealBannerText = document.getElementById("shiftRevealBannerText");
}
