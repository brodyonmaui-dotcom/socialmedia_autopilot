/**
 * Rep detection from the motion profile (F31, docs/design/F30-F32.md). Pure and import-free.
 *
 * Reps are periodic: the bar (or the body) moves, pauses, moves back, every 0.8–5 s, so the clip's motion samples
 * (motion.ts, 10 fps) correlate with themselves one period later. Walking between machines, panning and setting up
 * are aperiodic and usually high: the frame changes a lot, but never in a rhythm.
 *
 *  - `periodicityScore(x, fps)`: the normalised autocorrelation peak in the 0.8–5 s lag band (0 = no rhythm,
 *    1 = a perfect one). The signal is detrended first; the first clear peak (prominence ≥ 0.3 over the trough before
 *    it) is the period. A period shorter than the band (footsteps, camera shake) scores 0. Only lags up to a third of
 *    the window count (three periods must fit), which keeps a random walk's slow wander from looking like reps.
 *  - `windowScores` / `periodicityProfile(motion, fps)`: that score for 8 s windows slid every 0.5 s, and per sample
 *    the score of the window centred on it. Lags up to 2.7 s are measured at 8 s (three periods must fit); slower reps
 *    rely on the vision labels.
 *  - `classifyMotion(motion, fps)`: per sample, `rep` (inside periodic windows, moving, a run of at least
 *    minRepWindowS) and `transition` (aperiodic AND high motion: walking, panning).
 */

export const PERIOD_BAND_S: readonly [number, number] = [0.8, 5];
/** Analysis window around each sample (seconds). Lags up to a third of it are measured (2.7 s at 8 s). */
export const PERIODICITY_WINDOW_S = 8;
/** A second, shorter scale so a short set between rests (5–8 s) is found too. */
export const PERIODICITY_SHORT_WINDOW_S = 5;
export const PERIODICITY_STEP_S = 0.5;
/** A sample is rep-like at or above this score. Random walks stay under ~0.5 (tests), noisy sines score ~0.75+. */
export const REP_PERIODICITY_MIN = 0.55;
/** Motion (mean |ΔY| at 160 px) under this is someone standing still / sensor noise, never a rep. */
export const REP_MOTION_FLOOR = 0.8;
/** Reps rise and fall: the motion's spread over ±1 s must be at least this share of its level (a steady pan isn't). */
export const REP_MIN_VARIATION = 0.2;
/** The period starting (or ending) at a rep sample must correlate this well with the next (or previous) one. */
export const REP_LOCAL_REPEAT_MIN = 0.5;
/** Rep stretches lose this much at each end; transitions grow by it. */
export const REP_EDGE_TRIM_S = 0.5;
/** A peak must rise this far above the trough before it to count as a period. */
const MIN_PROMINENCE = 0.3;
/** Default for EditorRules.minRepWindowS. */
export const DEFAULT_MIN_REP_WINDOW_S = 2;

export interface PeriodicityResult {
  /** 0..1 */
  score: number;
  /** The period found (seconds), or null. */
  periodS: number | null;
}

/** Least-squares line removed (a slow drift in light or exposure isn't a rhythm). Pure. */
export function detrend(x: readonly number[]): number[] {
  const n = x.length;
  if (n < 2) return x.map(() => 0);
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < n; i++) {
    const v = x[i]!;
    sx += i;
    sy += v;
    sxx += i * i;
    sxy += i * v;
  }
  const den = n * sxx - sx * sx;
  const b = den ? (n * sxy - sx * sy) / den : 0;
  const a = (sy - b * sx) / n;
  return x.map((v, i) => v - (a + b * i));
}

/** Normalised autocorrelation r[0..maxLag] (Pearson over the overlap, so r[k] = 1 for a perfect period k). Pure. */
export function autocorrelation(y: readonly number[], maxLag: number): number[] {
  const n = y.length;
  const r: number[] = [1];
  for (let k = 1; k <= maxLag && k < n; k++) {
    let s = 0;
    let e1 = 0;
    let e2 = 0;
    for (let t = 0; t + k < n; t++) {
      const a = y[t]!;
      const b = y[t + k]!;
      s += a * b;
      e1 += a * a;
      e2 += b * b;
    }
    r.push(e1 > 0 && e2 > 0 ? s / Math.sqrt(e1 * e2) : 0);
  }
  return r;
}

/** The periodicity of one stretch of motion samples (pure). See the file comment. */
export function periodicityScore(x: readonly number[], fps: number, opts: { bandS?: readonly [number, number] } = {}): PeriodicityResult {
  const none: PeriodicityResult = { score: 0, periodS: null };
  const band = opts.bandS ?? PERIOD_BAND_S;
  const n = x.length;
  if (!(fps > 0) || n < 8) return none;
  const y = detrend(x);
  let energy = 0;
  for (const v of y) energy += v * v;
  if (energy / n < 1e-6) return none; // a still frame
  const kMin = Math.max(1, Math.round(band[0] * fps));
  const kMax = Math.min(Math.round(band[1] * fps), Math.floor(n / 3));
  if (kMax <= kMin) return none;
  const r = autocorrelation(y, kMax + 1);
  let trough = 1;
  for (let k = 1; k < r.length - 1 && k <= kMax; k++) {
    trough = Math.min(trough, r[k - 1]!);
    const isPeak = r[k]! >= r[k - 1]! && r[k]! >= r[k + 1]!;
    if (!isPeak || r[k]! <= 0 || r[k]! - trough < MIN_PROMINENCE) continue;
    // The fundamental: faster than the band (footsteps, shake) is not a rep rhythm.
    if (k < kMin * 0.95) return none;
    return { score: Math.round(Math.min(1, r[k]!) * 1000) / 1000, periodS: Math.round((k / fps) * 100) / 100 };
  }
  return none;
}

export interface WindowScore {
  /** Sample range [start, end). */
  start: number;
  end: number;
  score: number;
  periodS: number | null;
}

/**
 * Periodicity of `windowS` windows slid every `stepS` over the clip (pure). The last window is aligned to the clip's
 * end; a clip shorter than the window is one window.
 */
export function windowScores(motion: readonly number[], fps: number, opts: { windowS?: number; stepS?: number; bandS?: readonly [number, number] } = {}): WindowScore[] {
  const n = motion.length;
  if (!n || !(fps > 0)) return [];
  const w = Math.min(n, Math.max(8, Math.round((opts.windowS ?? PERIODICITY_WINDOW_S) * fps)));
  const step = Math.max(1, Math.round((opts.stepS ?? PERIODICITY_STEP_S) * fps));
  const starts: number[] = [];
  for (let s = 0; s + w <= n; s += step) starts.push(s);
  if (starts[starts.length - 1] !== n - w) starts.push(n - w);
  return starts.map((start) => ({ start, end: start + w, ...periodicityScore(motion.slice(start, start + w), fps, { bandS: opts.bandS }) }));
}

/** Per sample, the score of the window centred nearest to it (pure): how rhythmic the motion around it is. */
export function periodicityProfile(motion: readonly number[], fps: number, opts: { windowS?: number; stepS?: number; bandS?: readonly [number, number] } = {}): number[] {
  return centredProfile(windowScores(motion, fps, opts), motion.length);
}

function centredProfile(ws: readonly WindowScore[], n: number): number[] {
  const out = new Array<number>(n).fill(0);
  if (!ws.length) return out;
  let j = 0;
  for (let i = 0; i < n; i++) {
    while (j + 1 < ws.length && Math.abs((ws[j + 1]!.start + ws[j + 1]!.end) / 2 - i) <= Math.abs((ws[j]!.start + ws[j]!.end) / 2 - i)) j++;
    out[i] = ws[j]!.score;
  }
  return out;
}

/** Pearson correlation of x[a, a+len) with x[b, b+len) (0 when either is flat or out of range). Pure. */
export function pearson(x: readonly number[], a: number, b: number, len: number): number {
  if (len < 3 || a < 0 || b < 0 || a + len > x.length || b + len > x.length) return 0;
  let sa = 0;
  let sb = 0;
  for (let k = 0; k < len; k++) {
    sa += x[a + k]!;
    sb += x[b + k]!;
  }
  const ma = sa / len;
  const mb = sb / len;
  let num = 0;
  let ea = 0;
  let eb = 0;
  for (let k = 0; k < len; k++) {
    const u = x[a + k]! - ma;
    const v = x[b + k]! - mb;
    num += u * v;
    ea += u * u;
    eb += v * v;
  }
  return ea > 0 && eb > 0 ? num / Math.sqrt(ea * eb) : 0;
}

/** Standard deviation of each sample's ±halfS neighbourhood (pure). */
export function localStd(x: readonly number[], fps: number, halfS = 1): number[] {
  const n = x.length;
  const h = Math.max(1, Math.round(halfS * fps));
  const pre = [0];
  const pre2 = [0];
  for (const v of x) {
    pre.push(pre[pre.length - 1]! + v);
    pre2.push(pre2[pre2.length - 1]! + v * v);
  }
  return x.map((_, i) => {
    const a = Math.max(0, i - h);
    const b = Math.min(n, i + h + 1);
    const m = (pre[b]! - pre[a]!) / (b - a);
    return Math.sqrt(Math.max(0, (pre2[b]! - pre2[a]!) / (b - a) - m * m));
  });
}

/** Mean of each sample's ±halfS neighbourhood (pure). */
export function localMean(x: readonly number[], fps: number, halfS = 0.5): number[] {
  const n = x.length;
  const h = Math.max(0, Math.round(halfS * fps));
  const pre = [0];
  for (const v of x) pre.push(pre[pre.length - 1]! + v);
  return x.map((_, i) => {
    const a = Math.max(0, i - h);
    const b = Math.min(n, i + h + 1);
    return (pre[b]! - pre[a]!) / (b - a);
  });
}

const median = (x: readonly number[]) => {
  if (!x.length) return 0;
  const s = [...x].sort((a, b) => a - b);
  return s[Math.floor((s.length - 1) / 2)]!;
};

/** Runs of `true` as [startIndex, endIndex) pairs (pure). */
export function trueRuns(mask: readonly boolean[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let s = -1;
  for (let i = 0; i <= mask.length; i++) {
    if (i < mask.length && mask[i]) {
      if (s < 0) s = i;
    } else if (s >= 0) {
      out.push([s, i]);
      s = -1;
    }
  }
  return out;
}

export interface MotionClasses {
  /** Per sample: the score of the window centred on it. */
  periodicity: number[];
  /** In a periodic, moving stretch of at least minRepWindowS: the reps. */
  rep: boolean[];
  /** Aperiodic and high (above the clip's median and the floor): walking between machines, panning, setting up. */
  transition: boolean[];
}

/**
 * Per-sample rep / transition classes of a clip (pure).
 *  - rep: covered by a periodic window (8 s or 5 s; score ≥ REP_PERIODICITY_MIN) whose neighbour 0.5 s away is periodic too
 *    (one lucky window in a stretch of walking never counts), actually moving and rising/falling (not a steady pan),
 *    in a run of ≥ minRepWindowS. A sample
 *    counts when ANY such window covers it, so a set's first and last reps are kept even though the window centred
 *    on them half-overlaps the rest or walking around the set.
 *    Each stretch then loses REP_EDGE_TRIM_S at both ends.
 *  - transition: no rhythm at the sample (not a rep sample as above) and the motion there is high (above the clip's
 *    median and the floor); widened by REP_EDGE_TRIM_S.
 */
export function classifyMotion(motion: readonly number[], fps: number, opts: { minRepWindowS?: number } = {}): MotionClasses {
  const n = motion.length;
  const long = windowScores(motion, fps);
  const periodicity = centredProfile(long, n);
  const level = localMean(motion, fps, 0.5);
  const high = Math.max(REP_MOTION_FLOOR * 1.5, median(motion));
  const covered = new Array<boolean>(n).fill(false);
  /** The period (samples) of the best periodic window covering each sample. */
  const period = new Array<number>(n).fill(0);
  const best = new Array<number>(n).fill(0);
  for (const ws of [long, windowScores(motion, fps, { windowS: PERIODICITY_SHORT_WINDOW_S })]) {
    const isP = (j: number) => j >= 0 && j < ws.length && ws[j]!.score >= REP_PERIODICITY_MIN;
    ws.forEach((w, j) => {
      if (!isP(j) || (ws.length > 1 && !isP(j - 1) && !isP(j + 1))) return;
      for (let i = w.start; i < w.end; i++) {
        covered[i] = true;
        if (w.score > best[i]!) {
          best[i] = w.score;
          period[i] = Math.round((w.periodS ?? 0) * fps);
        }
      }
    });
  }
  const spread = localStd(motion, fps, 1);
  // At a set's edge a window that is mostly reps also covers a little of the walking next to it: keep only samples
  // where the period starting (or ending) at them repeats the period after (or before) it.
  const repeats = (i: number): boolean => {
    const P = period[i]!;
    if (P < 2) return true;
    const sims: number[] = [];
    if (i + 2 * P <= n) sims.push(pearson(motion, i, i + P, P));
    const e = i + 1 - P; // the period ending at i
    if (e - P >= 0) sims.push(pearson(motion, e, e - P, P));
    return !sims.length || Math.max(...sims) >= REP_LOCAL_REPEAT_MIN;
  };
  const core = covered.map((c, i) => c && level[i]! >= REP_MOTION_FLOOR && spread[i]! >= REP_MIN_VARIATION * level[i]! && repeats(i));
  // Rep stretches lose REP_EDGE_TRIM_S at each end (where the analysis can't tell the last rep from the first step
  // away), then must still last minRepWindowS.
  const trim = Math.round(REP_EDGE_TRIM_S * fps);
  const minLen = Math.max(1, Math.round((opts.minRepWindowS ?? DEFAULT_MIN_REP_WINDOW_S) * fps));
  const rep = new Array<boolean>(n).fill(false);
  for (const [a0, b0] of trueRuns(core)) {
    const a = a0 + trim;
    const b = b0 - trim;
    if (b - a >= minLen) for (let i = a; i < b; i++) rep[i] = true;
  }
  // Transitions: no rhythm here and the motion is high; widened by the same margin, so the edge of a walk counts too.
  const rough = motion.map((_, i) => !core[i] && level[i]! >= high);
  const transition = new Array<boolean>(n).fill(false);
  for (const [a, b] of trueRuns(rough)) for (let i = Math.max(0, a - trim); i < Math.min(n, b + trim); i++) transition[i] = true;
  return { periodicity, rep, transition };
}

// ---------- Rep count (F33) ----------

export interface RepStretch {
  /** Seconds into the clip [a, b). */
  a: number;
  b: number;
  /** The rhythm's period (seconds), or null when it couldn't be measured. */
  periodS: number | null;
  /** Periods in the stretch (its trimmed ends added back), or null without a period. */
  reps: number | null;
  /** Mean motion inside the stretch (how hard it moves). */
  effort: number;
}

/**
 * The period of one stretch of motion samples (pure): the autocorrelation peak of the stretch itself (when three
 * periods fit), else of the 8 s window around its middle.
 */
export function stretchPeriod(motion: readonly number[], fps: number, a: number, b: number): number | null {
  const i = Math.max(0, Math.floor(a * fps));
  const j = Math.min(motion.length, Math.ceil(b * fps));
  const own = periodicityScore(motion.slice(i, j), fps);
  if (own.periodS && own.score >= REP_PERIODICITY_MIN * 0.8) return own.periodS;
  const mid = Math.round((i + j) / 2);
  const half = Math.round((PERIODICITY_WINDOW_S * fps) / 2);
  const around = periodicityScore(motion.slice(Math.max(0, mid - half), Math.min(motion.length, mid + half)), fps);
  return around.periodS && around.score >= REP_PERIODICITY_MIN ? around.periodS : own.periodS;
}

/**
 * Reps in a stretch (pure): its length plus the REP_EDGE_TRIM_S classifyMotion cut off each end, over the period,
 * rounded. null without a period.
 */
export function repsIn(lengthS: number, periodS: number | null): number | null {
  if (!periodS || !(periodS > 0) || !(lengthS > 0)) return null;
  return Math.max(1, Math.round((lengthS + 2 * REP_EDGE_TRIM_S) / periodS));
}

/**
 * The clean rep stretches of a clip (pure), in time order: classifyMotion's rep runs (periodic, moving, ≥
 * minRepWindowS), each with its period, rep count and effort.
 */
export function repStretches(motion: readonly number[], fps: number, opts: { minRepWindowS?: number } = {}): RepStretch[] {
  const cls = classifyMotion(motion, fps, opts);
  return trueRuns(cls.rep).map(([i, j]) => {
    const a = Math.round((i / fps) * 1000) / 1000;
    const b = Math.round((j / fps) * 1000) / 1000;
    const periodS = stretchPeriod(motion, fps, a, b);
    let s = 0;
    for (let k = i; k < j; k++) s += motion[k]!;
    return { a, b, periodS, reps: repsIn(b - a, periodS), effort: Math.round((s / Math.max(1, j - i)) * 100) / 100 };
  });
}

/**
 * Rep count per clip (F33): the number of periods in the longest clean rep stretch. null when the clip has no rep
 * stretch with a measurable rhythm.
 */
export function repCount(motion: readonly number[], fps: number, opts: { minRepWindowS?: number } = {}): number | null {
  const best = repStretches(motion, fps, opts)
    .filter((s) => s.reps != null)
    .sort((x, y) => y.b - y.a - (x.b - x.a))[0];
  return best?.reps ?? null;
}

/**
 * Rep boundaries inside [a, b] (pure): the moments the motion bottoms out between two reps (the lockout or the turn),
 * found as the lowest smoothed sample in each period-long step. Seconds, ascending, at least 0.6 period apart.
 */
export function repBoundaries(motion: readonly number[], fps: number, a: number, b: number, periodS: number | null): number[] {
  if (!periodS || !(periodS > 0)) return [];
  const sm = localMean(motion, fps, 0.15);
  const i0 = Math.max(0, Math.floor(a * fps));
  const i1 = Math.min(motion.length - 1, Math.ceil(b * fps));
  const P = Math.max(2, Math.round(periodS * fps));
  const out: number[] = [];
  // Local minima, then thinned to one per ~period (the lowest wins).
  const mins: number[] = [];
  for (let i = i0; i <= i1; i++) {
    const v = sm[i]!;
    const l = i > 0 ? sm[i - 1]! : Infinity;
    const r = i + 1 < sm.length ? sm[i + 1]! : Infinity;
    if (v <= l && v <= r) mins.push(i);
  }
  for (const i of mins) {
    const last = out.length ? Math.round(out[out.length - 1]! * fps) : -Infinity;
    if (i - last >= 0.6 * P) out.push(i / fps);
    else if (sm[i]! < sm[last]!) out[out.length - 1] = i / fps;
  }
  return out.map((t) => Math.round(t * 1000) / 1000);
}
