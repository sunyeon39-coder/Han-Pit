/** TV 모드 — 목록이 화면에 꽉 차도록 글자 크기 단계 고르기 (tv-mode.js 에서 분리) */


/**
 * 목록이 칸 높이를 넘지 않게 — 항목 수가 적으면 크게, 많으면 글자를 줄이고 2~3열로 나눈다.
 * 모든 크기·여백이 em 단위라 글자 크기(scale) 하나로 행 높이까지 같이 줄어든다.
 * 세로 순서(1열 위→아래, 다음 열)로 채워 읽는 순서가 자연스럽다.
 */
const FIT_STEPS = [
  // [열 수, 시작 배율, 최소 배율]
  [1, 1.5, 0.8],
  [2, 1.1, 0.62],
  [3, 0.9, 0.5],
  [4, 0.75, 0.4]
];

/** 칸을 넘치거나, 이름(교대 들어가는 사람·지금 근무자·대기자)이 "…"로 잘리면 넘친 것으로 본다 */
function overflows(el) {
  if (el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1) return true;
  for (const name of el.querySelectorAll(".gl-tv-up__next, .gl-tv-up__prev, .gl-tv-w__name, .gl-tv-chain__flow")) {
    if (name.scrollWidth > name.clientWidth + 1) return true;
  }
  return false;
}

/* 1초마다 다시 그리지만 글자 크기 맞추기(여러 번 재측정)는 목록 내용·칸 크기가 바뀔 때만 —
   근무자 휴대폰은 TV 화면이 기본이라 매초 반복 측정은 배터리·발열 부담이 크다 */
const fitCache = new WeakMap();

export function fitList(list) {
  if (!list) return;
  const n = list.children.length;
  const key = `${list.clientWidth}x${list.clientHeight}|${[...list.querySelectorAll(".gl-tv-up__event, .gl-tv-up__seat, .gl-tv-up__next, .gl-tv-up__prev, .gl-tv-w__name, .gl-tv-chain__flow, .gl-tv-empty")]
    .map((x) => x.textContent)
    .join("\u0001")}|${[...list.querySelectorAll(".gl-tv-up__time, .gl-tv-w__time")].map((x) => x.textContent.length).join(",")}`;
  const cached = fitCache.get(list);
  if (cached && cached.key === key) {
    list.style.setProperty("--cols", cached.cols);
    list.style.setProperty("--rows", cached.rows);
    list.style.fontSize = cached.font;
    return;
  }
  fitListMeasure(list, n);
  fitCache.set(list, {
    key,
    cols: list.style.getPropertyValue("--cols"),
    rows: list.style.getPropertyValue("--rows"),
    font: list.style.fontSize
  });
}

/** 휴대폰 폭 — 글자를 줄이거나 열을 나누지 않고, 한 줄씩 크게 + 목록 안에서 스크롤 */
const PHONE_MQ = typeof window !== "undefined" && window.matchMedia ? window.matchMedia("(max-width: 760px)") : null;

function fitListMeasure(list, n) {
  if (PHONE_MQ?.matches) {
    list.style.setProperty("--cols", "1");
    list.style.setProperty("--rows", String(Math.max(1, n)));
    list.style.fontSize = "1em";
    return;
  }
  const apply = (cols, scale) => {
    list.style.setProperty("--cols", String(cols));
    list.style.setProperty("--rows", String(Math.max(1, Math.ceil(n / cols))));
    list.style.fontSize = `${scale}em`;
  };
  if (!n || list.firstElementChild?.classList.contains("gl-tv-empty")) {
    apply(1, 1);
    return;
  }
  for (const [cols, start, min] of FIT_STEPS) {
    if (cols > 1 && n < cols * 2) continue; // 열을 나눌 만큼 많지 않으면 건너뜀
    for (let scale = start; scale >= min - 1e-9; scale -= 0.05) {
      apply(cols, Number(scale.toFixed(2)));
      if (!overflows(list)) return;
    }
  }
  // 그래도 넘치면 가장 촘촘한 설정으로 둔다
  const [cols, , min] = FIT_STEPS[FIT_STEPS.length - 1];
  apply(cols, min);
}
