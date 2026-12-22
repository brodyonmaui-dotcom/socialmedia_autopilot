// Clips whose brightest white sits far below white were darkened by an old HDR conversion (seen on the 10/2026 to
// 11/2026 clips: peak ~0.63 in every one). They're brought back to a normal white before the edit is rendered.
// The clip in the library isn't touched; Studio renders from that one, so an edit rebuilt there is darker again.

/** Peaks from this up are a normal picture, including a real night scene with one bright lamp. */
export const NORMAL_PEAK = 0.8;
const TARGET = 0.96;
const FLOOR = 0.45; // never stretch more than this, however dark: it would only show noise

/** 0..1 from the luma maximum of a picture in the given range. */
export const peakOf = (yMax: number, fullRange: boolean) => Math.min(1, Math.max(0, fullRange ? yMax / 255 : (yMax - 16) / 219));

/** ffmpeg filter that fixes a clip's light, or null when nothing is needed. `gamma` (1..1.8) lifts a dark scene by hand. */
export function lightFilter(peak: number, gamma = 1): string | null {
  const f: string[] = [];
  if (peak > 0 && peak < NORMAL_PEAK) f.push(`curves=all='0/0 ${Math.max(peak, FLOOR).toFixed(3)}/${TARGET} 1/1'`);
  if (gamma > 1) f.push(`eq=gamma=${Math.min(1.8, gamma).toFixed(2)}`);
  return f.length ? f.join(",") : null;
}
