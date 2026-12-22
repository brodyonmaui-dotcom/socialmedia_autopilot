// Clips whose brightest white sits far below white were darkened by an old HDR conversion (seen on the 10/2026 to
// 11/2026 clips: peak ~0.63 in every one). They're brought back to a normal white before the edit is rendered.
// The clip in the library isn't touched; Studio renders from that one, so an edit rebuilt there is darker again.

/** Peaks from this up are a normal picture, including a real night scene with one bright lamp. */
export const NORMAL_PEAK = 0.8;
/** Short of full white on purpose: at 0.96 the first two gym edits came back as "too bright" (2026-12-22). */
const TARGET = 0.82;
const FLOOR = 0.45; // never stretch more than this, however dark: it would only show noise

/** 0..1 from the luma maximum of a picture in the given range. */
export const peakOf = (yMax: number, fullRange: boolean) => Math.min(1, Math.max(0, fullRange ? yMax / 255 : (yMax - 16) / 219));

/** ffmpeg filter that fixes a clip's light, or null when nothing is needed. `gamma` by hand: 1.1 to 1.8 lifts a dark scene, 0.6 to 0.9 dims a bright one. */
export function lightFilter(peak: number, gamma = 1): string | null {
  const f: string[] = [];
  if (peak > 0 && peak < NORMAL_PEAK) f.push(`curves=all='0/0 ${Math.max(peak, FLOOR).toFixed(3)}/${TARGET} 1/1'`);
  if (gamma !== 1) f.push(`eq=gamma=${Math.min(1.8, Math.max(0.6, gamma)).toFixed(2)}`);
  return f.length ? f.join(",") : null;
}

/** Average light of a finished gym video, 0 to 255. His own exports sit near 50; the ones he called too bright at 80 to 88. */
export const GYM_LIGHT = { low: 40, high: 74 } as const;
export const lightNote = (avg: number): string | null =>
  avg > GYM_LIGHT.high ? `brighter than he likes (${Math.round(avg)}, aim for ${GYM_LIGHT.low} to ${GYM_LIGHT.high}): add "gamma" below 1, like 0.85` : avg < GYM_LIGHT.low ? `very dark (${Math.round(avg)}): is he easy to see?` : null;
