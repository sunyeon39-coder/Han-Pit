/**
 * 인건비 엑셀 — 날짜별 "근무 시간표" 시트 (출근 → 퇴근을 15분 칸 막대로)
 *
 * 엑셀 라이브러리(무료판)는 칸 색칠·차트를 못 넣어서, 근무한 칸을 "█" 로 채워
 * 가로 막대 그래프처럼 보이게 한다. 순수 함수 — 브라우저 없이 테스트할 수 있다.
 */

export const TIMELINE_SLOT_MIN = 15;
const SLOT_MS = TIMELINE_SLOT_MIN * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const KST_OFFSET_MS = 9 * HOUR_MS; // Asia/Seoul — 서머타임 없음
const OP_DAY_START_HOUR = 6;
export const TIMELINE_BAR = "█";

/** 운영일 키(YYYY-MM-DD, 06:00 시작) — attendance-operational-day.js 와 같은 기준 */
export function operationalDayKeyKst(ms) {
  const d = new Date(Number(ms) + KST_OFFSET_MS - OP_DAY_START_HOUR * HOUR_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

function hhmmKst(ms) {
  const d = new Date(Number(ms) + KST_OFFSET_MS);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}

function hmDuration(ms) {
  const totalMin = Math.round(Math.max(0, ms) / 60000);
  return `${Math.floor(totalMin / 60)}:${String(totalMin % 60).padStart(2, "0")}`;
}

/** 서울 시각 기준 정시로 내림/올림 */
function floorHourKst(ms) {
  return Math.floor((ms + KST_OFFSET_MS) / HOUR_MS) * HOUR_MS - KST_OFFSET_MS;
}
function ceilHourKst(ms) {
  return Math.ceil((ms + KST_OFFSET_MS) / HOUR_MS) * HOUR_MS - KST_OFFSET_MS;
}

function sessionRange(session = {}, nowMs = Date.now()) {
  const start = Number(session?.startMs || 0);
  const end = session?.open ? nowMs : Number(session?.endMs || 0);
  if (!start || !(end > start)) return null;
  return [start, end];
}

/**
 * @param {Array<{ name: string, sessions?: Array<{ startMs: number, endMs?: number, open?: boolean }> }>} rows
 * @param {string} dayKey 운영일 키 (YYYY-MM-DD)
 * @returns {{ aoa: any[][], cols: { wch: number }[], merges: object[] } | null} 그 날 근무한 사람이 없으면 null
 */
export function buildTimelineSheetForDay(rows = [], dayKey = "", nowMs = Date.now()) {
  const people = [];
  for (const r of rows || []) {
    const spans = (Array.isArray(r?.sessions) ? r.sessions : [])
      .map((s) => sessionRange(s, nowMs))
      .filter((x) => x && operationalDayKeyKst(x[0]) === dayKey)
      .sort((a, b) => a[0] - b[0]);
    const openNow = (Array.isArray(r?.sessions) ? r.sessions : []).some(
      (x) => x?.open && operationalDayKeyKst(Number(x.startMs || 0)) === dayKey
    );
    if (spans.length) people.push({ name: String(r?.name || "-"), spans, openNow });
  }
  if (!people.length) return null;

  const minStart = Math.min(...people.map((p) => p.spans[0][0]));
  const maxEnd = Math.max(...people.map((p) => Math.max(...p.spans.map((s) => s[1]))));
  const from = floorHourKst(minStart);
  const to = Math.max(ceilHourKst(maxEnd), from + HOUR_MS);
  const slots = Math.round((to - from) / SLOT_MS);

  // 맨 앞 정보 칸: 이름, 출근, 퇴근, 근무 (여러 번 출퇴근하면 첫 출근 / 마지막 퇴근, 근무는 합계)
  const INFO = ["이름", "출근", "퇴근", "근무"];
  const header = [...INFO];
  for (let i = 0; i < slots; i++) {
    const t = from + i * SLOT_MS;
    // 정시 칸에만 시각을 적고 그 시간의 4칸을 하나로 합친다
    header.push(i % (60 / TIMELINE_SLOT_MIN) === 0 ? hhmmKst(t) : "");
  }

  people.sort((a, b) => a.spans[0][0] - b.spans[0][0] || a.name.localeCompare(b.name, "ko"));
  const body = people.map((p) => {
    const first = p.spans[0][0];
    const last = Math.max(...p.spans.map((s) => s[1]));
    const total = p.spans.reduce((acc, [a, b]) => acc + (b - a), 0);
    const line = [p.name, hhmmKst(first), p.openNow ? "근무 중" : hhmmKst(last), hmDuration(total)];
    for (let i = 0; i < slots; i++) {
      const a = from + i * SLOT_MS;
      const b = a + SLOT_MS;
      // 칸의 절반 이상 근무했으면 채운다
      let covered = 0;
      for (const [s, e] of p.spans) covered += Math.max(0, Math.min(b, e) - Math.max(a, s));
      line.push(covered * 2 >= SLOT_MS ? TIMELINE_BAR : "");
    }
    return line;
  });

  const perHour = 60 / TIMELINE_SLOT_MIN;
  const merges = [];
  for (let i = 0; i < slots; i += perHour) {
    const c0 = INFO.length + i;
    const c1 = Math.min(INFO.length + slots - 1, c0 + perHour - 1);
    if (c1 > c0) merges.push({ s: { r: 0, c: c0 }, e: { r: 0, c: c1 } });
  }

  return {
    aoa: [header, ...body],
    cols: [{ wch: 12 }, { wch: 7 }, { wch: 8 }, { wch: 7 }, ...Array.from({ length: slots }, () => ({ wch: 2.2 }))],
    merges
  };
}

/** 엑셀 시트 이름 — "시간표 12-24" (/ 는 시트 이름에 못 쓴다) */
export function timelineSheetName(dayKey = "") {
  const [, m, d] = String(dayKey).split("-");
  return m && d ? `시간표 ${Number(m)}-${Number(d)}` : `시간표 ${dayKey}`.slice(0, 31);
}
