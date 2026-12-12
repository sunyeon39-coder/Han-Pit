/**
 * 근무자 알림음 — 부드러운 "띵-동" 차임 (2026-12-12, 날카롭다는 의견으로 3kHz 사각파에서 교체).
 *
 * 예전 교훈: 880Hz~1kHz 삼각파 + 빠른 감쇠는 휴대폰 스피커에서 작게 들렸다. 그래서
 *  - 폰 스피커가 잘 내는 1.3~2.1kHz 대역의 사인파(+약한 배음으로 또렷하게)
 *  - 금방 사라지지 않게 감쇠를 천천히(끝까지 35% 이상 유지), 최대 음량으로 정규화
 * 같은 샘플로 Web Audio(안드로이드·PC)와 iOS <audio>(무음 스위치 무시용 WAV)를 둘 다 만든다 —
 * 기기마다 소리가 달라지지 않게.
 *
 * notes: [주파수(Hz), 길이(초)]
 */
export const CHIMES = {
  // 배치 알림: 띵-동 (A6 → F6)
  seat: [[1760, 0.3], [1397, 0.5]],
  // 딜러 호출: 올라가는 세 음 (E6 · G6 · C7) — 배치 알림과 구별되게
  call: [[1319, 0.18], [1568, 0.18], [2093, 0.42]]
};

const NOTE_GAP = 0.025;

/** kind 의 차임을 rate(Hz) 로 렌더링한 Float32 샘플(-1~1) */
export function chimeSamples(kind = "seat", rate = 22050) {
  const notes = CHIMES[kind] || CHIMES.seat;
  const gapN = Math.floor(rate * NOTE_GAP);
  const total = notes.reduce((acc, [, dur]) => acc + Math.floor(rate * dur) + gapN, 0);
  const out = new Float32Array(total);
  let o = 0;
  const attack = Math.floor(rate * 0.008);
  const release = Math.floor(rate * 0.03);
  for (const [freq, dur] of notes) {
    const n = Math.floor(rate * dur);
    for (let i = 0; i < n; i += 1) {
      const t = i / rate;
      // 종소리처럼 줄어들되 바닥(35%)을 둬서 끝까지 들리게, 앞뒤는 딸깍 방지
      const decay = 0.35 + 0.65 * Math.exp(-t / 0.2);
      const edge = Math.min(1, i / attack, (n - i) / release);
      const w = 2 * Math.PI * freq * t;
      const wave = Math.sin(w) * 0.86 + Math.sin(2 * w) * 0.11 + Math.sin(3 * w) * 0.03;
      out[o + i] = wave * decay * edge;
    }
    o += n + gapN;
  }
  let peak = 0;
  for (let i = 0; i < out.length; i += 1) peak = Math.max(peak, Math.abs(out[i]));
  const k = peak > 0 ? 0.98 / peak : 1;
  for (let i = 0; i < out.length; i += 1) out[i] *= k;
  return out;
}

/** 16-bit mono PCM WAV → Blob URL (iOS <audio> 용) */
export function chimeWavUrl(kind = "seat", rate = 22050) {
  const s = chimeSamples(kind, rate);
  const buf = new ArrayBuffer(44 + s.length * 2);
  const v = new DataView(buf);
  const w = (off, str) => [...str].forEach((c, i) => v.setUint8(off + i, c.charCodeAt(0)));
  w(0, "RIFF");
  v.setUint32(4, 36 + s.length * 2, true);
  w(8, "WAVE");
  w(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  w(36, "data");
  v.setUint32(40, s.length * 2, true);
  for (let i = 0; i < s.length; i += 1) v.setInt16(44 + i * 2, Math.round(s[i] * 32767), true);
  return URL.createObjectURL(new Blob([buf], { type: "audio/wav" }));
}

const bufferCache = new WeakMap(); // AudioContext → Map(kind → AudioBuffer)

/** Web Audio 로 차임 재생. 반환: 재생 길이(초), 실패 시 0 */
export function playChime(ctx, kind = "seat", volume = 1) {
  if (!ctx) return 0;
  let perCtx = bufferCache.get(ctx);
  if (!perCtx) {
    perCtx = new Map();
    bufferCache.set(ctx, perCtx);
  }
  let buffer = perCtx.get(kind);
  if (!buffer) {
    const rate = ctx.sampleRate || 44100;
    const samples = chimeSamples(kind, rate);
    buffer = ctx.createBuffer(1, samples.length, rate);
    buffer.getChannelData(0).set(samples);
    perCtx.set(kind, buffer);
  }
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  const gain = ctx.createGain();
  gain.gain.value = Math.max(0, Math.min(1, Number(volume) || 1));
  src.connect(gain);
  gain.connect(ctx.destination);
  src.start();
  return buffer.duration;
}
