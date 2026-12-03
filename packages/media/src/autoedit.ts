/**
 * Auto-edit planner (F27, docs/design/F27.md). Pure: motion profiles + a style (+ the sound's beats, a hook line and a
 * seed) → a Studio EDL (edl.ts), so every automatic edit renders with runEdl and stays editable in Studio.
 * Deterministic for a seed; the output always passes parseEdl (or this throws in plain words).
 *
 *  1. Clips in recording order (createdAt, then name); at most style.maxClips (the liveliest / steadiest kept).
 *  2. A target length inside style.lengthS (capped by the footage), cut into shots inside style.shotS. With beatSync
 *     and a beat grid every cut, and the end, sits on a beat (snapped to the 30 fps frame grid).
 *  3. Shots are shared out over the clips in order; inside a clip each shot takes the best window of its stretch of
 *     the clip (action: most motion = the reps; steady: least motion, then best lit = the pose), in clip order.
 *  4. Hook text from the start (in the style's font), the sound + volumes from the style, cover = the peak-motion
 *     (action) or the best-lit (steady) frame of the edit.
 *
 * Editor rules (F31, feedback.ts): with `requireReps` / `avoidTransitions` each clip is first cut down to the stretches
 * the rules allow (periodicity.ts: periodic motion = reps, aperiodic + high = walking; vision labels when cached:
 * no "walking"/"setup" frame), and those stretches are planned like clips of their own. Too little allowed footage
 * makes the edit shorter, down to lengthS[0], or fails in plain words; it never pads with what the rules left out.
 * `avoidSourceIds` drops those clips. Without rules the plan is exactly the F27 one.
 */
import { EDL_LIMITS, parseEdl, type Edl, type EdlClip, type EdlSpeed } from "./edl.js";
import { seededRandom } from "./edit-hooks.js";
import { DEFAULT_EDITOR_RULES, mergeRules, rulesActive, rulesNeedWindows, type EditorRules } from "./feedback.js";
import { classifyMotion, trueRuns } from "./periodicity.js";
import type { EditStyle } from "./style.js";
import { visionBlockedMask, visionRepMask, type VisionActivity, type VisionFrame } from "./vision.js";

export interface AutoEditClip {
  mediaId: string;
  /** The file's length (runEdl refuses an out point past it). */
  durationS: number;
  /** Motion profile samples (motion.ts). */
  motion: number[];
  luma: number[];
  /** Samples per second of motion/luma (default 10). */
  fps?: number;
  /** Recording order: media created_at (ISO), then the file name. */
  createdAt?: string | null;
  name?: string | null;
  /** Cached vision labels of the clip (vision.ts), when the rules needed them and AI is set up. */
  vision?: readonly VisionFrame[] | null;
}

export interface AutoEditPlanInput {
  style: EditStyle;
  clips: AutoEditClip[];
  /** Beat times in the sound, seconds (beats.ts). Used only with style.beatSync and a sound. */
  beats?: number[] | null;
  /** The bed (style.music.mode 'library', resolved by the job); absent/null = no sound. */
  soundId?: string | null;
  hook?: string | null;
  seed: number;
  /** What the editor has learned for the type (feedback.ts); absent = none. */
  rules?: Partial<EditorRules> | null;
}

/** Why a plan couldn't be made, in plain words (stored as the auto edit's error). */
export class AutoEditPlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AutoEditPlanError";
  }
}

const FPS_OUT = EDL_LIMITS.fps;
/** Skip the first/last 0.3 s of a clip (the tap on the record button) when the clip is long enough. */
const EDGE_S = 0.3;
/** Gap between two windows of the same clip, so a cut is never a 1-frame jump. */
const GAP_S = 0.2;
/** Keep the out point this far inside the file. */
const END_SAFETY_S = 0.05;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const snapFrame = (t: number) => Math.round(t * FPS_OUT) / FPS_OUT;

interface Prepared extends AutoEditClip {
  fps: number;
  /** Usable source span [lo, hi] (seconds). */
  lo: number;
  hi: number;
  order: number;
  score: number;
}

const naturalCmp = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true, sensitivity: "base" });

/** Recording order (pure): created_at, then name, then id. */
export function recordingOrder<T extends { createdAt?: string | null; name?: string | null; mediaId: string }>(clips: readonly T[]): T[] {
  const ts = (c: T) => {
    const t = c.createdAt ? Date.parse(c.createdAt) : NaN;
    return Number.isFinite(t) ? t : Number.MAX_SAFE_INTEGER;
  };
  return [...clips].sort((a, b) => ts(a) - ts(b) || naturalCmp(a.name ?? "", b.name ?? "") || a.mediaId.localeCompare(b.mediaId));
}

/** Mean of samples [i, j) via prefix sums (pure); clamped to the array, never empty. */
function windowMeans(values: number[]): (i: number, j: number) => number {
  const pre = [0];
  for (const v of values) pre.push(pre[pre.length - 1]! + v);
  const n = values.length;
  return (i, j) => {
    const a = Math.max(0, Math.min(n - 1, i));
    const b = Math.max(a + 1, Math.min(n, j));
    return (pre[b]! - pre[a]!) / (b - a);
  };
}

/** Window score: action = mean motion; steady = −mean motion + a little light (luma/255 × 1.5). */
function scorer(c: Prepared, pick: EditStyle["pick"]): (startS: number, lenS: number) => number {
  const m = windowMeans(c.motion);
  const l = windowMeans(c.luma);
  return (startS, lenS) => {
    const i = Math.floor(startS * c.fps);
    const j = Math.max(i + 1, Math.ceil((startS + lenS) * c.fps));
    return pick === "action" ? m(i, j) : -m(i, j) + (1.5 * l(i, j)) / 255;
  };
}

/** Whole-clip score for choosing which clips to keep: action = 90th percentile motion; steady = best steady window. */
function clipScore(c: Prepared, pick: EditStyle["pick"], shotS: number): number {
  if (pick === "action") {
    const s = [...c.motion].sort((a, b) => a - b);
    return s[Math.floor(0.9 * (s.length - 1))] ?? 0;
  }
  const f = scorer(c, pick);
  let best = -Infinity;
  for (let t = c.lo; t + shotS <= c.hi + 1e-9; t += 0.1) best = Math.max(best, f(t, shotS));
  return Number.isFinite(best) ? best : -Infinity;
}

/**
 * Cut times on the output timeline, ending at T (pure). Without beats: shot lengths drawn inside [lo, hi]. With
 * beats (output-timeline times, frame-snapped): each cut is the beat nearest the drawn length inside [lo, hi].
 */
export function chooseCuts(T: number, shot: [number, number], rng: () => number, beats?: number[] | null): number[] {
  const [lo, hi] = shot;
  const cuts: number[] = [];
  let t = 0;
  const minPiece = Math.max(EDL_LIMITS.minPieceS * 2, 0.3);
  for (let guard = 0; guard < 500 && T - t > 1e-6; guard++) {
    if (T - t <= hi + 1e-6) {
      cuts.push(T);
      break;
    }
    const want = t + lo + rng() * (hi - lo);
    let next: number;
    if (beats && beats.length) {
      const inRange = beats.filter((b) => b >= t + lo - 1e-6 && b <= t + hi + 1e-6 && b < T - minPiece);
      const pool = inRange.length ? inRange : beats.filter((b) => b > t + minPiece && b < T - minPiece).slice(0, 1);
      if (!pool.length) {
        cuts.push(T);
        break;
      }
      next = pool.reduce((a, b) => (Math.abs(b - want) < Math.abs(a - want) ? b : a));
    } else {
      next = want;
      // Never leave a last piece shorter than lo: split what's left evenly instead.
      if (T - next < lo) next = T - lo >= t + lo ? T - lo : t + (T - t) / 2;
      next = snapFrame(next);
    }
    cuts.push(next);
    t = next;
  }
  return cuts;
}

/** Shot counts per clip (in clip order) so every clip fits its shots; null when impossible (pure). */
function allocate(lens: number[], caps: number[], rng: () => number): number[] | null {
  const k = caps.length;
  const n = lens.length;
  if (n < k) return null;
  const counts = caps.map(() => Math.floor(n / k));
  // The extra shots go to the clips with the most room (seeded tie-break).
  const order = caps.map((c, i) => ({ i, c: c + rng() * 1e-3 })).sort((a, b) => b.c - a.c);
  for (let e = 0; e < n % k; e++) counts[order[e]!.i]!++;
  const need = (cs: number[]) => {
    const out: number[] = [];
    let p = 0;
    for (const c of cs) {
      let s = 0;
      for (let j = 0; j < c; j++) s += lens[p + j]! + GAP_S;
      out.push(s - (c ? GAP_S : 0));
      p += c;
    }
    return out;
  };
  for (let it = 0; it < 200; it++) {
    const used = need(counts);
    const over = used.findIndex((u, i) => u > caps[i]! + 1e-6);
    if (over < 0) return counts.every((c) => c >= 1) ? counts : null;
    if (counts[over]! <= 1) return null;
    const spare = used.map((u, i) => (i === over ? -Infinity : caps[i]! - u));
    const to = spare.indexOf(Math.max(...spare));
    if (!(spare[to]! > 0)) return null;
    counts[over]!--;
    counts[to]!++;
  }
  return null;
}

/** Among the best few candidates (≥ 0.5 s apart, within 15% of the best) the seed picks one; the best is twice as likely. */
function seededTop(cands: Array<{ t: number; s: number }>, rng: () => number): { t: number; s: number } | null {
  const top: typeof cands = [];
  for (const cd of cands) {
    if (top.length >= 3) break;
    if (top.every((x) => Math.abs(x.t - cd.t) >= 0.5)) top.push(cd);
  }
  if (!top.length) return null;
  const best = top[0]!;
  const near = top.filter((x) => x.s >= best.s - Math.abs(best.s) * 0.15 - 1e-9);
  const weights = near.map((_, i) => (i === 0 ? 2 : 1));
  let roll = rng() * weights.reduce((x, y) => x + y, 0);
  for (const [i, cd] of near.entries()) {
    roll -= weights[i]!;
    if (roll < 0) return cd;
  }
  return near[0]!;
}

/**
 * The windows for one clip's shots (source lengths, in output order), returned as start times in clip order (pure).
 * First choice: the best m non-overlapping windows anywhere in the clip (all inside the reps, or the m steadiest
 * poses), sorted by time; each shot is centred in its window. When they can't be packed that way, shot j looks in
 * the j-th stretch of the clip, then anywhere that still leaves room for the rest.
 */
function pickWindows(c: Prepared, srcLens: number[], pick: EditStyle["pick"], rng: () => number): number[] {
  const score = scorer(c, pick);
  const m = srcLens.length;
  const Lmax = Math.max(...srcLens);
  if (m * Lmax + (m - 1) * GAP_S <= c.hi - c.lo + 1e-9) {
    // The m non-overlapping windows with the best total score (DP over 0.1 s starts); a little seeded jitter on
    // each start's score varies the plan between seeds without leaving the good stretches.
    const ts: number[] = [];
    for (let t = c.lo; t + Lmax <= c.hi + 1e-9; t += 0.1) ts.push(r3(t));
    const raw = ts.map((t) => score(t, Lmax));
    const range = Math.max(...raw) - Math.min(...raw) || 1;
    const sc = raw.map((v) => v + (rng() - 0.5) * 0.02 * range);
    const n = ts.length;
    // prev[i] = last start index that leaves room for a window before ts[i].
    const prev = ts.map((t) => {
      let k = -1;
      for (let i = 0; i < n && ts[i]! <= t - Lmax - GAP_S + 1e-9; i++) k = i;
      return k;
    });
    let best: number[] = sc.slice(); // best total with j+1 windows, the last starting at i
    const back: number[][] = [sc.map(() => -1)];
    for (let j = 1; j < m; j++) {
      const prefArg: number[] = [];
      let arg = -1;
      for (let i = 0; i < n; i++) {
        if (best[i]! > -Infinity && (arg < 0 || best[i]! > best[arg]!)) arg = i;
        prefArg.push(arg);
      }
      const next = new Array<number>(n).fill(-Infinity);
      const bk = new Array<number>(n).fill(-1);
      for (let i = 0; i < n; i++) {
        const p = prev[i]! >= 0 ? prefArg[prev[i]!]! : -1;
        if (p >= 0) {
          next[i] = best[p]! + sc[i]!;
          bk[i] = p;
        }
      }
      best = next;
      back.push(bk);
    }
    let end = -1;
    for (let i = 0; i < n; i++) if (best[i]! > -Infinity && (end < 0 || best[i]! > best[end]!)) end = i;
    if (end >= 0) {
      const chosen: number[] = [];
      for (let j = m - 1, i = end; j >= 0 && i >= 0; j--) {
        chosen.unshift(ts[i]!);
        i = back[j]![i]!;
      }
      if (chosen.length === m) return chosen.map((t, j) => r3(t + (Lmax - srcLens[j]!) / 2));
    }
  }
  const starts: number[] = [];
  const span = c.hi - c.lo;
  let earliest = c.lo;
  for (let j = 0; j < m; j++) {
    const L = srcLens[j]!;
    const rest = srcLens.slice(j + 1).reduce((a, b) => a + b + GAP_S, 0);
    const latest = c.hi - L - rest;
    let a = Math.max(earliest, c.lo + (j * span) / m);
    let b = Math.min(latest, c.lo + ((j + 1) * span) / m - L);
    if (b < a - 1e-9) {
      a = earliest;
      b = latest;
    }
    if (b < a - 1e-9) b = a; // the allocation guarantees room; float noise only
    const cands: Array<{ t: number; s: number }> = [];
    for (let t = a; t <= b + 1e-9; t += 0.1) cands.push({ t: r3(t), s: score(t, L) });
    cands.sort((x, y) => y.s - x.s || x.t - y.t);
    const t = seededTop(cands, rng)?.t ?? r3(a);
    starts.push(t);
    earliest = t + L + GAP_S;
  }
  return starts;
}

/** Action score of one stretch: the 90th percentile motion inside it (steady: the clip scorer, already span-bound). */
function segmentScore(c: Prepared, pick: EditStyle["pick"], shotS: number): number {
  if (pick !== "action") return clipScore(c, pick, shotS);
  const a = Math.max(0, Math.floor(c.lo * c.fps));
  const b = Math.min(c.motion.length, Math.max(a + 1, Math.ceil(c.hi * c.fps)));
  const s = c.motion.slice(a, b).sort((x, y) => x - y);
  return s[Math.floor(0.9 * (s.length - 1))] ?? 0;
}

/**
 * The stretches of a clip the rules allow, in seconds inside [lo, hi] (pure). requireReps: periodic, moving motion in
 * a run of at least minRepWindowS, or within a second of a frame vision labelled "rep"; never within reach of a
 * "walking"/"setup" frame. avoidTransitions: no aperiodic, high motion, no "walking" frame.
 */
export function allowedSegments(
  c: { motion: readonly number[]; fps: number; lo: number; hi: number; vision?: readonly VisionFrame[] | null },
  rules: EditorRules,
  minSegS: number,
): Array<[number, number]> {
  const n = c.motion.length;
  const cls = classifyMotion(c.motion, c.fps, { minRepWindowS: rules.minRepWindowS });
  const frames = c.vision ?? null;
  const visRep = frames?.length ? visionRepMask(frames, n, c.fps) : null;
  const kinds: VisionActivity[] = rules.requireReps ? ["walking", "setup"] : ["walking"];
  const blocked = frames?.length ? visionBlockedMask(frames, n, c.fps, kinds) : null;
  const ok = c.motion.map((_, i) => {
    if (rules.requireReps && !(cls.rep[i] || visRep?.[i])) return false;
    if (rules.avoidTransitions && cls.transition[i]) return false;
    return !blocked?.[i];
  });
  const out: Array<[number, number]> = [];
  for (const [a, b] of trueRuns(ok)) {
    const lo = Math.max(c.lo, a / c.fps);
    const hi = Math.min(c.hi, b / c.fps);
    if (hi - lo >= minSegS - 1e-9) out.push([r3(lo), r3(hi)]);
  }
  return out;
}

/** The plain reason when the rules leave too little footage. */
function rulesShortError(rules: EditorRules, style: EditStyle, foundS: number): AutoEditPlanError {
  const found = foundS > 0 ? ` (about ${Math.floor(foundS)} seconds found)` : "";
  const need = `a ${Number(style.lengthS[0].toFixed(1))}-second edit`;
  return new AutoEditPlanError(
    rules.requireReps
      ? `Not enough reps found in these clips for ${need}${found}. Add clips with more sets in them, or lower the style's shortest length.`
      : `Not enough footage left once the walking between machines is cut out, for ${need}${found}. Add more clips, or lower the style's shortest length.`,
  );
}

/** Plans one edit. Throws AutoEditPlanError in plain words when the clips can't make one. */
export function planAutoEdit(input: AutoEditPlanInput): Edl {
  const { style } = input;
  const rng = seededRandom(input.seed);
  const speed = style.speed as EdlSpeed;
  const [shotLo, shotHi] = style.shotS;

  // 1. Usable clips, recording order, at most maxClips.
  const usable: Prepared[] = recordingOrder(input.clips)
    .map((c, order) => {
      const fps = c.fps && c.fps > 0 ? c.fps : 10;
      const dur = Math.min(c.durationS, c.motion.length / fps + 0.1) - END_SAFETY_S;
      const edge = dur >= 3 ? EDGE_S : 0;
      return { ...c, fps, lo: edge, hi: Math.max(0, dur - edge), order, score: 0 };
    })
    .filter((c) => c.motion.length > 1 && c.motion.length === c.luma.length && c.hi - c.lo >= Math.max(0.5, shotLo * speed * 0.5));
  if (!usable.length) throw new AutoEditPlanError("None of these clips is long enough to use.");
  const rules: EditorRules | null = input.rules ? mergeRules(DEFAULT_EDITOR_RULES, input.rules) : null;
  const windowRules = !!rules && rulesNeedWindows(rules);
  let pool = usable;
  if (rules && rulesActive(rules) && rules.avoidSourceIds.length) {
    const avoid = new Set(rules.avoidSourceIds);
    pool = usable.filter((c) => !avoid.has(c.mediaId.toLowerCase()));
    if (!pool.length) throw new AutoEditPlanError("Every clip here is one you asked the editor to leave out. Pick other clips.");
  }
  let chosen: Prepared[];
  if (rules && windowRules) {
    // F31: each clip cut down to the stretches the rules allow; the best maxClips clips (by their best stretch) kept.
    const minSeg = Math.max(0.5, shotLo * speed * 0.5, rules.requireReps ? rules.minRepWindowS : 0);
    const perClip = pool
      .map((c) => {
        const segs = allowedSegments(c, rules, minSeg).map((seg) => ({ ...c, lo: seg[0], hi: seg[1] }));
        for (const sg of segs) sg.score = segmentScore(sg, style.pick, Math.min(shotLo * speed, sg.hi - sg.lo));
        return { c, segs, best: Math.max(-Infinity, ...segs.map((sg) => sg.score)) };
      })
      .filter((x) => x.segs.length);
    if (!perClip.length) throw rulesShortError(rules, style, 0);
    let keep = perClip;
    if (perClip.length > style.maxClips) {
      keep = [...perClip]
        .sort((a, b) => b.best * (1 + (rng() - 0.5) * 0.1) - a.best * (1 + (rng() - 0.5) * 0.1) || a.c.order - b.c.order)
        .slice(0, style.maxClips)
        .sort((a, b) => a.c.order - b.c.order);
    }
    chosen = keep.flatMap((x) => x.segs).map((sg, order) => ({ ...sg, order }));
    const found = chosen.reduce((sum, c) => sum + (c.hi - c.lo) / speed, 0);
    if (found * 0.92 < style.lengthS[0] - 1e-6) throw rulesShortError(rules, style, found);
  } else {
    for (const c of pool) c.score = clipScore(c, style.pick, Math.min(shotLo * speed, c.hi - c.lo));
    chosen = pool;
    if (pool.length > style.maxClips) {
      chosen = [...pool]
        .sort((a, b) => b.score * (1 + (rng() - 0.5) * 0.1) - a.score * (1 + (rng() - 0.5) * 0.1) || a.order - b.order)
        .slice(0, style.maxClips)
        .sort((a, b) => a.order - b.order);
    }
  }

  // 2. Sound and beats (output timeline: the sound is read from offsetS, which is its first beat when early).
  const sound = style.music.mode === "library" && input.soundId ? input.soundId : null;
  const rawBeats = style.beatSync && sound && input.beats && input.beats.length >= 4 ? input.beats : null;
  const offsetS = rawBeats && rawBeats[0]! < 8 ? r3(rawBeats[0]!) : 0;
  const beats = rawBeats ? [...new Set(rawBeats.map((b) => snapFrame(b - offsetS)).filter((b) => b > 0))].sort((a, b) => a - b) : null;

  // Target length: drawn inside lengthS, capped by the footage (each clip's span at this speed).
  const capOut = chosen.reduce((s, c) => s + (c.hi - c.lo) / speed, 0);
  const [lenLo, lenHi] = style.lengthS;
  let T = Math.min(lenLo + rng() * (lenHi - lenLo), capOut * 0.92, EDL_LIMITS.maxDurationS);
  if (beats) {
    const inRange = beats.filter((b) => b <= T + 1e-6 && b >= Math.min(lenLo, T) - 1e-6);
    const under = beats.filter((b) => b <= T + 1e-6);
    T = inRange.length ? inRange[inRange.length - 1]! : under.length ? under[under.length - 1]! : T;
  }
  T = snapFrame(T);
  if (T < EDL_LIMITS.minDurationS) throw new AutoEditPlanError(`These clips are too short for an edit (under ${EDL_LIMITS.minDurationS} seconds of usable video).`);

  // 3. Cuts → shots → clips. Until every clip fits its share: drop the last shot while the edit stays inside
  //    lengthS, else merge the two shortest neighbours (cuts stay on beats), else one shot as long as the longest clip.
  let cuts = chooseCuts(T, [shotLo, shotHi], rng, beats);
  // At most EDL_LIMITS.maxClips pieces: merge the shortest neighbouring pair (cuts stay on beats).
  while (cuts.length > EDL_LIMITS.maxClips) {
    const lens = cuts.map((c, i) => c - (i ? cuts[i - 1]! : 0));
    let k = 0;
    for (let i = 1; i < cuts.length - 1; i++) if (lens[i]! + lens[i + 1]! < lens[k]! + lens[k + 1]!) k = i;
    cuts = cuts.filter((_, i) => i !== k);
  }
  let counts: number[] | null = null;
  let clips = chosen;
  const tooShort = () => new AutoEditPlanError("These clips are too short for this style. Pick more clips or shorten the style's length.");
  for (let guard = 0; guard < 400 && !counts; guard++) {
    const lens = cuts.map((c, i) => c - (i ? cuts[i - 1]! : 0));
    if (lens.length < clips.length) {
      // Fewer shots than clips: keep the best-scoring clips (still in recording order).
      clips = [...clips]
        .sort((a, b) => b.score - a.score || a.order - b.order)
        .slice(0, lens.length)
        .sort((a, b) => a.order - b.order);
    }
    counts = allocate(
      lens.map((l) => l * speed),
      clips.map((c) => c.hi - c.lo),
      rng,
    );
    if (counts) break;
    if (cuts.length > 1 && cuts[cuts.length - 2]! >= Math.max(lenLo, EDL_LIMITS.minDurationS) - 1e-6) {
      cuts = cuts.slice(0, -1);
    } else if (cuts.length > 1) {
      let k = 0; // remove cut k (merging shots k and k+1): the pair with the shortest total
      for (let i = 1; i < cuts.length - 1; i++) if (lens[i]! + lens[i + 1]! < lens[k]! + lens[k + 1]!) k = i;
      cuts = cuts.filter((_, i) => i !== k);
    } else {
      const longest = [...clips, ...chosen].sort((a, b) => b.hi - b.lo - (a.hi - a.lo))[0]!;
      let t = snapFrame((longest.hi - longest.lo) / speed - 1 / FPS_OUT);
      if (beats) t = beats.filter((b) => b <= t).pop() ?? t;
      if (t < EDL_LIMITS.minDurationS || t >= cuts[0]!) throw tooShort();
      cuts = [t];
      clips = [longest];
    }
  }
  if (!counts) throw tooShort();

  // 4. Windows per clip, then the EDL clips with exact cumulative timing (each cut within a millisecond of its target).
  const edlClips: EdlClip[] = [];
  const placed: Array<{ c: Prepared; srcIn: number; outStart: number }> = [];
  let shot = 0;
  let cum = 0;
  for (const [ci, c] of clips.entries()) {
    const n = counts[ci]!;
    const srcLens = cuts.slice(shot, shot + n).map((cut, k) => (cut - (shot + k ? cuts[shot + k - 1]! : 0)) * speed);
    const starts = pickWindows(c, srcLens, style.pick, rng);
    for (let k = 0; k < n; k++) {
      const target = cuts[shot + k]!;
      const inS = r3(starts[k]!);
      let outS = r3(inS + (target - cum) * speed);
      const maxOut = r3(c.durationS - END_SAFETY_S);
      let i = inS;
      if (outS > maxOut) {
        i = r3(inS - (outS - maxOut));
        outS = maxOut;
      }
      const piece = r3((outS - i) / speed);
      edlClips.push({ mediaId: c.mediaId.toLowerCase(), inS: Math.max(0, i), outS, speed });
      placed.push({ c, srcIn: Math.max(0, i), outStart: cum });
      cum = r3(cum + piece);
    }
    shot += n;
  }

  // 5. Hook text, sound, cover.
  const total = cum;
  // The rules never pad: a plan that came out under the style's shortest length (allowing a beat) fails instead.
  if (rules && windowRules && total < style.lengthS[0] - 0.75) throw rulesShortError(rules, style, total);
  const texts: Edl["texts"] = [];
  const hook = (input.hook ?? "").replace(/\s+/g, " ").trim();
  if (style.hookText.on && hook) {
    const words = hook.split(" ");
    let text = "";
    for (const w of words) if ([...`${text} ${w}`.trim()].length <= EDL_LIMITS.maxTextChars) text = `${text} ${w}`.trim();
    if (text) texts.push({ text, startS: 0, endS: r3(Math.min(style.hookText.durationS, total)), position: style.hookText.position, style: "bold", font: style.hookText.font ?? "classic" });
  }
  let coverS: number | null = null;
  let bestV = -Infinity;
  for (const [k, p] of placed.entries()) {
    const ec = edlClips[k]!;
    for (let t = ec.inS; t < ec.outS - 1e-9; t += 1 / p.c.fps) {
      const idx = Math.min(p.c.motion.length - 1, Math.floor(t * p.c.fps));
      const v = style.pick === "action" ? p.c.motion[idx]! : p.c.luma[idx]! - p.c.motion[idx]! * 2;
      const out = r3(p.outStart + (t - ec.inS) / speed);
      if (v > bestV + 1e-9 && out < total - 0.05) {
        bestV = v;
        coverS = out;
      }
    }
  }

  const edl: Edl = {
    v: 1,
    fit: style.fit,
    clips: edlClips,
    texts,
    sound: sound ? { soundId: sound, offsetS, volume: style.music.mode === "library" ? style.music.volume : 0 } : null,
    originalVolume: style.originalVolume,
    coverS,
  };
  const parsed = parseEdl(edl);
  if (!parsed.ok) throw new AutoEditPlanError(`The plan didn't pass the edit rules: ${parsed.error}`);
  return parsed.edl;
}

/** Output-timeline cut times of an EDL (each piece's end), for tests and the Review card. Pure. */
export function edlCutTimes(edl: Pick<Edl, "clips">): number[] {
  const out: number[] = [];
  let t = 0;
  for (const c of edl.clips) {
    t = r3(t + r3((c.outS - c.inS) / c.speed));
    out.push(t);
  }
  return out;
}
