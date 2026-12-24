// Clips whose brightest white sits far below white were darkened by an old HDR conversion (seen on the 10/2026 to
// 11/2026 clips: peak ~0.63 in every one). They're brought back to a normal white before the edit is rendered.
// The clip in the library isn't touched.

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

/**
 * The look of a gym video, measured on finished ones (luma 16 to 235, a frame a second): `avg` = all of the picture, `high` =
 * its bright tenth, which is where his skin and the lamp light sit.
 *   his own exports   avg 43 to 53, high 98 to 101
 *   he approved       avg 48 to 62, high 107 to 120
 *   "too bright"      avg 70 to 74
 *   "way too dark"    avg 39 to 42, high 82 to 91 (a plain gamma took the muscles away with the background, 2026-12-23)
 * So: a dark background and clear highlights. Never one number alone.
 */
export const GYM_LIGHT = { avg: [44, 64], high: 96 } as const;
export type LightWish = "darker" | "brighter";
const AIM: Record<LightWish | "normal", Light> = { darker: { avg: 47, high: 106 }, normal: { avg: 53, high: 114 }, brighter: { avg: 60, high: 122 } };

export interface Light {
  avg: number;
  high: number;
}
/** `hist` = how many pixels have each luma value (256 bins). */
export function lightOf(hist: ArrayLike<number>): Light {
  let n = 0;
  let sum = 0;
  for (let v = 0; v < 256; v++) {
    n += hist[v]!;
    sum += v * hist[v]!;
  }
  if (!n) return { avg: NaN, high: NaN };
  let left = n * 0.1;
  let high = 255;
  while (high > 0 && (left -= hist[high]!) > 0) high--;
  return { avg: sum / n, high };
}

const to01 = (y: number) => Math.min(1, Math.max(0, (y - 16) / 219));
/** Below the highlights `p`: down by the power `g`. Above: straight on to white. */
const curve = (x: number, p: number, h: number, g: number) => (x <= p ? h * (x / p) ** g : h + ((x - p) / (1 - p)) * (0.95 - h));

/**
 * The curve that gives this footage the look: its highlights go where they belong and stay, and everything below them sinks
 * until the average fits. Null when there's nothing to measure.
 */
export function gymLook(hist: ArrayLike<number>, wish?: LightWish): { filter: string; expect: Light } | null {
  const now = lightOf(hist);
  if (!Number.isFinite(now.avg) || now.high <= 20) return null;
  const aim = AIM[wish ?? "normal"];
  const p = Math.min(0.95, to01(now.high));
  // Highlights are lifted by a quarter at most: more only shows noise.
  const h = Math.min(to01(aim.high), p * 1.25);
  const after = (g: number) => {
    const out = new Float64Array(256);
    for (let v = 0; v < 256; v++) out[Math.round(16 + 219 * curve(to01(v), p, h, g))]! += hist[v]!;
    return lightOf(out);
  };
  let lo = 0.75;
  let hi = 2;
  for (let i = 0; i < 24; i++) {
    const g = (lo + hi) / 2;
    if (after(g).avg > aim.avg) lo = g;
    else hi = g;
  }
  const g = (lo + hi) / 2;
  const xs = [0, p * 0.2, p * 0.4, p * 0.6, p * 0.8, p, (1 + p) / 2, 1];
  // Bending the three colours down pulls them apart by about `g`: without taking that back, skin in a bright gym turns red.
  return { filter: `curves=master='${xs.map((x) => `${x.toFixed(3)}/${curve(x, p, h, g).toFixed(3)}`).join(" ")}',eq=saturation=${Math.min(0.85, 1 / g).toFixed(2)}`, expect: after(g) };
}

/** What's wrong with the light of a finished gym video, or null. */
export function lightProblem(l: Light): string | null {
  const n = `average ${Math.round(l.avg)}, highlights ${Math.round(l.high)}`;
  if (!Number.isFinite(l.avg)) return null;
  if (l.avg > GYM_LIGHT.avg[1]) return `too bright (${n}): he sent back everything from 70 up. "light": "darker" in the plan. White clothes close up count as bright: is the background dark in the frames, or did he see this very light before and say nothing about it? Then leave it.`;
  if (l.high < GYM_LIGHT.high) return `his muscles don't show (${n}, highlights belong above ${GYM_LIGHT.high}). "light": "brighter", or another clip: dark sleeves in a dark corner can't be saved.`;
  if (l.avg < GYM_LIGHT.avg[0]) return `too dark (${n}): that looked cheap to him. "light": "brighter", or another clip.`;
  return null;
}
