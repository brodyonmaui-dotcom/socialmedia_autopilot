/**
 * Three gym templates learned from example videos (F33, docs/design/F33.md): gym edit, day breakdown, split
 * breakdown. Pure: clip understanding (motion profile + cached vision labels + names) → a Studio EDL (edl.ts), so
 * Review, Redo with feedback, editor rules and Studio keep working. Deterministic for a seed; the output always passes
 * parseEdl, or the planner throws AutoEditPlanError in plain words.
 *
 * What the examples taught (and the planners follow):
 *  - No beat-synced montage: a gym edit is one continuous take of one set; a day breakdown is one continuous 6–8 s
 *    clip per exercise; a split breakdown is 1.2–2 s flashes with the text carrying the structure. Hard cuts only,
 *    speed 1.
 *  - Reps, never walking: every working shot sits inside a clean rep stretch (periodicity.ts, plus the vision labels
 *    when cached: never within reach of a "walking"/"setup" frame), whatever the type's editor rules say. The rules'
 *    left-out clips and minimum rep stretch still apply. Hooks and outros may use "posing" frames.
 *  - Text is the structure: a title from frame 0; labels change on the cut; classic bold white with a soft shadow or
 *    an outline, no boxes except the split's muscle pill (white box, black text). No call-to-action text.
 *
 * Every label comes from the exercise vocabulary (@autopilot/core EXERCISES) or the creator's split (place-checked
 * when saved; the worker lints every text again before rendering): never a place. When the split lists the creator's
 * own name for an exercise ("Rope Tricep Pushdowns"), the label uses it (splitExerciseNames).
 */
import { dayMuscles, dayNameFromText, dayTitle, inferDay, localDate, matchSplitDay, muscleSets, splitExerciseNames, tallyLine, weekdayIndex, WEEKDAYS, type CaptionTemplateContext, type Exercise, type Muscle, type SessionHints } from "@autopilot/core";
import { allowedSegments, AutoEditPlanError, recordingOrder, type AutoEditClip } from "./autoedit.js";
import { EDL_LIMITS, parseEdl, type Edl, type EdlClip, type EdlText } from "./edl.js";
import { seededRandom } from "./edit-hooks.js";
import { DEFAULT_EDITOR_RULES, mergeRules, type EditorRules } from "./feedback.js";
import { classifyMotion, repBoundaries, repsIn, repStretches, stretchPeriod } from "./periodicity.js";
import { groupSessions, type PoolClip, type Session } from "./sessions.js";
import { bedVolume, DEFAULT_TEMPLATE_PARAMS, type GymSplit, type GymTemplate, type TalkingStyle, type TemplateOptions, type TemplateParamsMap } from "./template-settings.js";
import { clipExercise, posingWindows, type VisionFrame } from "./vision.js";

const FPS_OUT = EDL_LIMITS.fps;
/** Skip the first/last 0.3 s of a clip (the tap on the record button) when the clip is long enough. */
const EDGE_S = 0.3;
/** Keep the out point this far inside the file. */
const END_SAFETY_S = 0.05;
/** Gap kept between two shots taken from the same clip. */
const GAP_S = 0.2;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const snap = (t: number) => Math.round(t * FPS_OUT) / FPS_OUT;
const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/** Where each text sits (share of the 1080×1920 frame; y = the block's centre) and how big it is (share of the width). */
export const TEMPLATE_TEXT = {
  dayTitle: { y: 0.47, size: 0.11 },
  daySubtitle: { y: 0.545, size: 0.05 },
  dayLabel: { y: 0.8, size: 0.06, delayS: 0.3 },
  splitTitle: { y: 0.2, size: 0.068 },
  splitHeader: { y: 0.18, size: 0.085 },
  splitPill: { y: 0.245, size: 0.045 },
  tally: { y0: 0.72, step: 0.04, size: 0.042, maxLines: 4 },
  gymLine: { y: 0.76, size: 0.042 },
} as const;

/** minS: the floor whatever the learned lengthS says (the spec's 8 s; an edit may end up to GYM_EDIT_SLACK_S shorter on a rep boundary). */
export const GYM_EDIT = { minReps: 4, maxReps: 10, lengthS: [8, 12] as const, capS: 20, minS: 8 } as const;
export const GYM_EDIT_SLACK_S = 0.5;
export const DAY_BREAKDOWN = { minExercises: 4, maxExercises: 7, shotS: [6, 8] as const, minShotS: 4.5, hookS: 3.5, minHookS: 3, outroS: 4, minOutroS: 3, lengthS: [35, 60] as const } as const;
export const SPLIT_BREAKDOWN = { minDays: 3, maxDays: 6, minExercises: 2, flashS: [1.2, 2] as const, flashes: [2, 5] as const, hookShotS: 1.3, hooks: 2, lastS: 1.5, perDayS: 4.4, capS: 35, recentDays: 10 } as const;

/** One clip as a template sees it. */
export interface TemplateClip extends AutoEditClip {
  folder?: string | null;
  videoType?: "workout" | "physique" | null;
}

/** A clean stretch of reps inside a clip (seconds). */
export interface RepSet {
  a: number;
  b: number;
  periodS: number | null;
  reps: number | null;
  effort: number;
  /** Rep boundaries (the motion bottoms out: a lockout or a turn), ascending. */
  boundaries: number[];
}

/** What a template knows about one clip. */
export interface ClipFacts {
  mediaId: string;
  order: number;
  durationS: number;
  fps: number;
  /** Usable span of the file (seconds). */
  lo: number;
  hi: number;
  motion: readonly number[];
  luma: readonly number[];
  recordedAt: string | null;
  name: string | null;
  folder: string | null;
  videoType: "workout" | "physique" | null;
  /** From the vision labels (majority), else the clip or folder name; null = unknown. */
  exercise: Exercise | null;
  /** Clean rep stretches, in time order (never walking or setup). */
  sets: RepSet[];
  /** The longest clean stretch with a rhythm (else the longest). */
  best: RepSet | null;
  /** Rep count of the clip: the periods in its longest clean stretch. */
  reps: number | null;
  /** Stretches around frames labelled "posing". */
  posing: Array<[number, number]>;
}

/** Templates always want reps and never walking; the type's rules add the left-out clips and the rep stretch length. */
export function templateRules(rules?: Partial<EditorRules> | null): EditorRules {
  const r = mergeRules(DEFAULT_EDITOR_RULES, rules ?? {});
  return { ...r, requireReps: true, avoidTransitions: true };
}

const meanOf = (xs: readonly number[], fps: number, a: number, b: number): number => {
  const i = Math.max(0, Math.floor(a * fps));
  const j = Math.min(xs.length, Math.max(i + 1, Math.ceil(b * fps)));
  let s = 0;
  for (let k = i; k < j; k++) s += xs[k]!;
  return j > i ? s / (j - i) : 0;
};

/** Understanding per clip (pure), in recording order; clips the rules leave out are dropped. */
export function clipFacts(clips: readonly TemplateClip[], rulesIn?: Partial<EditorRules> | null): ClipFacts[] {
  const rules = templateRules(rulesIn);
  const avoid = new Set(rules.avoidSourceIds.map((s) => s.toLowerCase()));
  return recordingOrder(clips)
    .filter((c) => !avoid.has(c.mediaId.toLowerCase()) && c.motion.length > 1)
    .map((c, order): ClipFacts => {
      const fps = c.fps && c.fps > 0 ? c.fps : 10;
      const dur = Math.min(c.durationS, c.motion.length / fps + 0.1) - END_SAFETY_S;
      const edge = dur >= 3 ? EDGE_S : 0;
      const lo = edge;
      const hi = Math.max(0, r3(dur - edge));
      const segs = hi - lo >= 1 ? allowedSegments({ motion: c.motion, fps, lo, hi, vision: c.vision }, rules, Math.max(1, rules.minRepWindowS)) : [];
      // A rhythm (and so a rep count) only where the motion itself is periodic over most of the stretch; a stretch the
      // vision labels alone let in (slow reps) has no count.
      const rep = segs.length ? classifyMotion(c.motion, fps, { minRepWindowS: rules.minRepWindowS }).rep : [];
      const sets: RepSet[] = segs.map(([a, b]) => {
        const i = Math.max(0, Math.floor(a * fps));
        const j = Math.min(rep.length, Math.ceil(b * fps));
        const periodic = j > i && rep.slice(i, j).filter(Boolean).length >= 0.5 * (j - i);
        const periodS = periodic ? stretchPeriod(c.motion, fps, a, b) : null;
        return { a, b, periodS, reps: repsIn(b - a, periodS), effort: Math.round(meanOf(c.motion, fps, a, b) * 100) / 100, boundaries: repBoundaries(c.motion, fps, a, b, periodS) };
      });
      const withReps = sets.filter((s) => s.reps != null);
      const longest = (xs: RepSet[]) => [...xs].sort((x, y) => y.b - y.a - (x.b - x.a) || x.a - y.a)[0] ?? null;
      const best = longest(withReps) ?? longest(sets);
      const posing = posingWindows(c.vision, c.durationS)
        .map(([a, b]): [number, number] => [Math.max(lo, a), Math.min(hi, b)])
        .filter(([a, b]) => b - a >= 1);
      return {
        mediaId: c.mediaId.toLowerCase(),
        order,
        durationS: c.durationS,
        fps,
        lo,
        hi,
        motion: c.motion,
        luma: c.luma,
        recordedAt: c.createdAt ?? null,
        name: c.name ?? null,
        folder: c.folder ?? null,
        videoType: c.videoType ?? null,
        exercise: c.videoType === "physique" ? null : clipExercise(c.vision, c.name, c.folder),
        sets,
        best,
        reps: (withReps.length ? longest(withReps)!.reps : null) ?? null,
        posing,
      };
    });
}

/** Among the items within `tol` of the best score the seed picks one; the best is twice as likely. Pure. */
function pickSeeded<T>(items: readonly T[], score: (x: T) => number, rng: () => number, tol = 0.1): T | null {
  if (!items.length) return null;
  const sorted = [...items].sort((a, b) => score(b) - score(a));
  const top = score(sorted[0]!);
  const near = sorted.filter((x) => score(x) >= top - Math.abs(top) * tol - 1e-9).slice(0, 3);
  const w = near.map((_, i) => (i === 0 ? 2 : 1));
  let roll = rng() * w.reduce((a, b) => a + b, 0);
  for (const [i, x] of near.entries()) {
    roll -= w[i]!;
    if (roll < 0) return x;
  }
  return near[0]!;
}

type Span = [number, number];
/** Windows already used, per clip (so no frame shows twice). */
type Used = Map<string, Span[]>;
const overlaps = (used: Used, id: string, a: number, b: number) => (used.get(id) ?? []).some(([x, y]) => a < y + GAP_S && b > x - GAP_S);
const markUsed = (used: Used, id: string, a: number, b: number) => used.set(id, [...(used.get(id) ?? []), [a, b]]);

/**
 * A `len`-second window inside [a, b] of a clip (pure): the in-point on a rep boundary (or the stretch start) where
 * the effort (mean motion) is highest, unless `steady` (least motion, then most light: a pose). With `snapOut`, the
 * out-point moves to the boundary nearest in+len within that many seconds (a lockout). null when it doesn't fit or
 * every placement touches a used window.
 */
function windowIn(f: ClipFacts, span: Span, len: number, o: { boundaries?: number[]; snapOut?: number; maxLen?: number; steady?: boolean; used?: Used; rng?: () => number } = {}): Span | null {
  const [a, b] = [Math.max(span[0], f.lo), Math.min(span[1], f.hi)];
  if (len > b - a + 1e-6) return null;
  const free = (t: number) => !o.used || !overlaps(o.used, f.mediaId, t, t + len);
  // In on a rep start (a boundary) whenever one fits; else anywhere in the stretch (quarter seconds).
  let starts = o.steady ? [] : (o.boundaries ?? []).filter((t) => t >= a - 1e-6 && t + len <= b + 1e-6).map((t) => r3(Math.max(a, t)));
  if (!starts.filter(free).length) {
    starts = [];
    for (let t = a; t + len <= b + 1e-6; t += 0.25) starts.push(r3(t));
  }
  const cands = [...new Set(starts)]
    .filter(free)
    .map((t) => ({ t, s: o.steady ? -meanOf(f.motion, f.fps, t, t + len) + meanOf(f.luma, f.fps, t, t + len) / 255 : meanOf(f.motion, f.fps, t, t + len) }));
  if (!cands.length) return null;
  const pick = o.rng ? pickSeeded(cands, (x) => x.s, o.rng, 0.05)! : [...cands].sort((x, y) => y.s - x.s || x.t - y.t)[0]!;
  let inS = snap(pick.t);
  if (inS < a - 1e-6) inS = snap(a + 1 / FPS_OUT);
  let outS = inS + len;
  if (o.snapOut && o.boundaries?.length) {
    const near = o.boundaries
      .filter((t) => Math.abs(t - outS) <= o.snapOut! && t <= b + 1e-6 && t - inS <= (o.maxLen ?? Infinity) + 1e-6 && (!o.used || !overlaps(o.used, f.mediaId, inS, t)))
      .sort((x, y) => Math.abs(x - outS) - Math.abs(y - outS))[0];
    if (near != null) outS = near;
  }
  outS = snap(Math.min(outS, b));
  if (outS - inS < Math.min(len, 1) - 1e-6 || outS <= inS) return null;
  return [r3(inS), r3(outS)];
}

/** Shots → EDL clips + each shot's start/end on the output timeline (exact, millisecond sums). */
function timeline(shots: Array<{ mediaId: string; inS: number; outS: number }>): { clips: EdlClip[]; starts: number[]; ends: number[]; total: number } {
  const clips: EdlClip[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  let t = 0;
  for (const s of shots) {
    clips.push({ mediaId: s.mediaId, inS: r3(s.inS), outS: r3(s.outS), speed: 1 });
    starts.push(t);
    t = r3(t + r3(s.outS - s.inS));
    ends.push(t);
  }
  return { clips, starts, ends, total: t };
}

const text = (t: string, startS: number, endS: number, y: number, size: number, look: Partial<EdlText> = {}): EdlText => ({
  text: t,
  startS: r3(startS),
  endS: r3(endS),
  position: y < 0.4 ? "top" : y > 0.6 ? "bottom" : "center",
  style: "bold",
  x: 0.5,
  y,
  size,
  color: "#FFFFFF",
  bg: "shadow",
  align: "center",
  font: "classic",
  ...look,
});

/** The finished EDL (parseEdl-checked). */
function finish(edl: Edl): Edl {
  const p = parseEdl(edl);
  if (!p.ok) throw new AutoEditPlanError(`The plan didn't pass the edit rules: ${p.error}`);
  return p.edl;
}

/** Sound bed per the options (the job resolves which sound; in-app / none → no bed). */
function bed(o: TemplateOptions, soundId: string | null | undefined, offsetS = 0): Edl["sound"] {
  if (!soundId || o.music.mode !== "library") return null;
  return { soundId: soundId.toLowerCase(), offsetS: r3(Math.max(0, offsetS)), volume: o.music.volume };
}

/** Music only when there's a bed (gym noise a hint under it); the clip's own sound when there's none (TikTok adds one). */
const originalVolume = (sound: Edl["sound"]) => (sound ? 0.1 : 1);

/**
 * Where the sound should start so its drop lands at `at` (default 35 %) of a `durationS` edit (pure). No drop → 0.
 * Never negative: a drop earlier than 20 % of the edit just plays early. Never a speed change.
 */
export function dropOffset(drop: number | null | undefined, durationS: number, at = 0.35): number {
  if (drop == null || !(durationS > 0) || !(drop > 0)) return 0;
  return r3(Math.max(0, drop - at * durationS));
}

export interface TemplateExerciseInfo {
  id: string;
  name: string;
  /** S: clips (sets) of it in the session; null = unknown. */
  sets: number | null;
  /** R: the median rep count of its clips; null = unknown. */
  reps: number | null;
  /** The label as drawn ("Lat Pulldown\n4 × 10"). */
  label: string;
}

export interface TemplateDayInfo {
  /** 1-based, as drawn ("Day 1"). */
  n: number;
  /** Creator-local day (YYYY-MM-DD) of the session. */
  day: string;
  /** The split's name for it, or the inferred one ("Push", "Back & Biceps"). */
  name: string;
  muscles: Muscle[];
  exercises: string[];
  /** The tally lines as drawn ("4 – CHEST"). */
  tally: string[];
}

/** What a template made, for the Review card, the caption and the preview. Stored in auto_edits.template_info. */
export interface TemplateInfo {
  template: GymTemplate | "talking";
  /** Day breakdown made from one finished full log (the whole video kept, labels laid over it). */
  mode?: "overlay";
  /** Talking / overlay: seconds of dead air trimmed at the head and the tail. */
  trimmedS?: [number, number];
  /** The title on screen ("Push Day", "My 4-Day Workout Split"); null for a gym edit. */
  title: string | null;
  dayName?: string | null;
  muscles?: Muscle[];
  exercises?: TemplateExerciseInfo[];
  days?: TemplateDayInfo[];
  /** Gym edit: the exercise and the reps shown. */
  exercise?: string | null;
  reps?: number | null;
  durationS: number;
}

export interface TemplatePlan {
  edl: Edl;
  info: TemplateInfo;
}

/** The caption pattern for a template's result (core composeTemplateCaption / research composeCaption). Pure. */
export function captionTemplateFor(info: TemplateInfo | null | undefined): CaptionTemplateContext | null {
  if (!info) return null;
  if (info.template === "split-breakdown") return { kind: "split-breakdown", days: info.days?.length ?? 0 };
  if (info.template === "day-breakdown") return { kind: "day-breakdown", dayName: info.dayName ?? undefined };
  if (info.template === "talking") return null; // the usual captions for the type
  return { kind: "gym-edit" };
}

interface PlanCommon {
  clips: TemplateClip[];
  /** F33 template parameters (settings template_params.<id>, learned from examples); absent = the spec's numbers. */
  params?: Partial<TemplateParamsMap[GymTemplate]> | null;
  options: TemplateOptions;
  /** The bed the job resolved from options.music (null = none). */
  soundId?: string | null;
  /** The type's editor rules (left-out clips, rep stretch length); reps-only and no-walking always apply. */
  rules?: Partial<EditorRules> | null;
  seed: number;
  /** The creator's split (settings gym_split): day names, and the creator's own exercise names for labels. */
  split?: GymSplit | null;
  /** TZ_CREATOR (a session's weekday and day); never stored. */
  timeZone?: string;
}

// ---------- 1) Gym edit ----------

export interface GymEditInput extends PlanCommon {
  /** The sound's drop (seconds into the sound; drop.ts), when one was found. */
  drop?: number | null;
}

/**
 * One clip, one continuous stretch of 4–10 clean reps, 8–12 s (hard cap 20), in on a rep start and out on a lockout;
 * no speed change, no zoom, no text (optional one small caps line); the sound's drop at ~35 % of the clip; grade per
 * the options.
 */
export function planGymEdit(input: GymEditInput): TemplatePlan {
  const rng = seededRandom(input.seed);
  const G = { ...DEFAULT_TEMPLATE_PARAMS["gym-edit"], ...(input.params as Partial<TemplateParamsMap["gym-edit"]> | null | undefined) };
  const facts = clipFacts(input.clips, input.rules).filter((f) => f.videoType !== "physique");
  // 2026-12-08: never under the floor (8 s; learned settings can raise it, not lower it) nor under minReps. Sets of
  // ~6–9 s used to give 5–7 s edits, some with 3 reps (whole reps were counted down to fit the set, nothing checked).
  const floor = Math.max(GYM_EDIT.minS, G.lengthS[0]);
  const shortest = floor - GYM_EDIT_SLACK_S;
  let cands = facts
    .flatMap((f) => f.sets.map((s) => ({ f, s, len: r3(s.b - s.a) })))
    .filter((x) => x.len >= shortest - 1e-6 && (x.s.reps == null || x.s.reps >= G.minReps));
  if (!cands.length)
    throw new AutoEditPlanError(
      "None of these clips has a clean set of at least 4 reps (about 8 seconds or more of reps, no walking or setup), so there's no gym edit to make. Pick a clip with a full set in it.",
    );
  const score = (x: (typeof cands)[number]) => Math.min(x.s.reps ?? Math.round(x.len / 2.5), G.maxReps) + x.s.effort / 5;
  // The cut for one candidate set, or null when it can't reach the floor with minReps whole reps.
  const cut = (pick: (typeof cands)[number]): { pick: (typeof cands)[number]; inS: number; outS: number; P: number | null } | null => {
    const P = pick.s.periodS;
    // With a tempo, the usable stretch runs from the first rep start to the last lockout: the detected set edges may
    // still hold a moment of the walk-in or walk-out, which only shows when the window takes (nearly) the whole set.
    const bs = P ? (pick.s.boundaries ?? []) : [];
    const a0 = bs.find((t) => t >= pick.s.a - 1e-6) ?? pick.s.a;
    // The detected end can run ~0.5 s into the walk-out (and the boundaries with it): the last lockout used sits clear of it.
    const b0 = P ? ([...bs].reverse().find((t) => t <= pick.s.b - GYM_EDIT_SLACK_S + 1e-6 && t > a0) ?? pick.s.b - GYM_EDIT_SLACK_S) : pick.s.b;
    const avail = r3(b0 - a0);
    if (avail < shortest - 1e-6) return null;
    let len: number;
    if (P) {
      let k = clamp(Math.round(10 / P), G.minReps, G.maxReps);
      while (k > G.minReps && k * P > G.lengthS[1]) k--;
      while (k < G.maxReps && k * P < floor && (k + 1) * P <= avail + 1e-6) k++;
      while (k > 1 && k * P > avail + 1e-6) k--;
      len = Math.min(k * P, G.capS, avail);
      // Whole reps fall short of the floor: take the floor (the out-point still snaps to a lockout below).
      if (len < floor) len = Math.min(avail, floor);
    } else len = Math.min(avail, Math.max(10, floor));
    const win =
      windowIn(pick.f, [a0, b0], len, { boundaries: pick.s.boundaries, snapOut: P ? 0.45 * P : undefined, maxLen: G.capS, rng }) ??
      windowIn(pick.f, [a0, b0], Math.min(len, avail));
    if (!win) return null;
    const [inS, outS] = win[1] - win[0] > G.capS ? [win[0], r3(win[0] + G.capS)] : win;
    if (outS - inS < shortest - 1e-6) return null;
    if (P && Math.round((outS - inS) / P) < G.minReps) return null;
    return { pick, inS, outS, P };
  };
  // The best set first (seeded among near-ties, as before); one that can't be cut long enough gives way to the next.
  let got: ReturnType<typeof cut> = null;
  while (!got && cands.length) {
    const pick = pickSeeded(cands, score, rng)!;
    got = cut(pick);
    if (!got) cands = cands.filter((x) => x !== pick);
  }
  if (!got)
    throw new AutoEditPlanError(
      "The sets in these clips are too short for a gym edit: it needs about 8 seconds or more of clean reps (4 or more), in one take. Pick a clip with a longer set.",
    );
  const { pick, inS, outS, P } = got;
  const tl = timeline([{ mediaId: pick.f.mediaId, inS, outS }]);
  const T = tl.total;
  const reps = P ? Math.max(1, Math.round((outS - inS) / P)) : null;
  const sound = bed(input.options, input.soundId, dropOffset(input.drop, T, G.dropAt));
  const texts: EdlText[] = [];
  if (input.options.lowerThird && pick.f.exercise) texts.push(text(labelNamer(input.split)(pick.f.exercise).toUpperCase(), 0.3, T, TEMPLATE_TEXT.gymLine.y, TEMPLATE_TEXT.gymLine.size));
  // Cover: the hardest moment of the set.
  let coverS = 0;
  let peak = -Infinity;
  for (let t = inS; t < outS - 0.05; t += 1 / pick.f.fps) {
    const v = pick.f.motion[Math.min(pick.f.motion.length - 1, Math.floor(t * pick.f.fps))]!;
    if (v > peak + 1e-9) {
      peak = v;
      coverS = r3(t - inS);
    }
  }
  const edl = finish({ v: 1, fit: "fill", clips: tl.clips, texts, sound, originalVolume: originalVolume(sound), coverS, ...(input.options.grade ? { grade: "moody" as const } : {}) });
  return { edl, info: { template: "gym-edit", title: null, exercise: pick.f.exercise ? labelNamer(input.split)(pick.f.exercise) : null, reps, durationS: T } };
}

// ---------- shared: exercises of one session ----------

interface SessionExercise {
  ex: Exercise;
  facts: ClipFacts[];
  /** S: sets of it in the session (the clips, or the session's real count when the job knows more). */
  sets: number;
  /** R: median reps of its clips (null = unknown). */
  reps: number | null;
  /** The best set (longest/hardest) with its clip. */
  best: { f: ClipFacts; s: RepSet } | null;
  first: number;
}

const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : Math.round((s[m - 1]! + s[m]!) / 2);
};

/**
 * Distinct exercises of a session in recording order, each with S, R and its best set at least `minLen` long. `avoid`:
 * clips whose sets lose to any other of the exercise's sets (a live gym edit shows them), used only when nothing else fits.
 */
function sessionExercises(facts: readonly ClipFacts[], minLen: number, setCounts?: Record<string, number> | null, rng?: () => number, avoid?: ReadonlySet<string>): SessionExercise[] {
  const by = new Map<string, SessionExercise>();
  for (const f of facts) {
    if (!f.exercise) continue;
    const cur = by.get(f.exercise.id) ?? { ex: f.exercise, facts: [], sets: 0, reps: null, best: null, first: f.order };
    cur.facts.push(f);
    by.set(f.exercise.id, cur);
  }
  return [...by.values()]
    .map((x) => {
      const reps = x.facts.map((f) => f.reps).filter((r): r is number => r != null && r >= 1 && r <= 30);
      const sets = Math.max(x.facts.length, Math.round(Number(setCounts?.[x.ex.id] ?? 0)) || 0);
      const all = x.facts.flatMap((f) => f.sets.filter((s) => s.b - s.a >= minLen - 1e-6).map((s) => ({ f, s })));
      const free = avoid?.size ? all.filter((c) => !avoid.has(c.f.mediaId)) : all;
      const cands = free.length ? free : all;
      const score = (c: { s: RepSet }) => Math.min(c.s.b - c.s.a, 8) + c.s.effort / 5;
      const best = rng ? pickSeeded(cands, score, rng) : ([...cands].sort((a, b) => score(b) - score(a))[0] ?? null);
      return { ...x, sets, reps: median(reps), best };
    })
    .sort((a, b) => a.first - b.first);
}

const setsOf = (xs: readonly SessionExercise[]) => xs.map((x) => ({ id: x.ex.id, sets: x.sets }));

/** The creator-local weekday of an instant ("mon"…"sun"); UTC for a missing or unknown zone, null for a bad date. Pure. */
export function weekdayOf(iso: string | null | undefined, timeZone?: string): SessionHints["weekday"] {
  const t = Date.parse(iso ?? "");
  if (!Number.isFinite(t) || t <= 0) return null;
  let ymd: string;
  try {
    ymd = localDate(new Date(t), timeZone || "UTC");
  } catch {
    ymd = new Date(t).toISOString().slice(0, 10);
  }
  return WEEKDAYS[weekdayIndex(ymd)] ?? null;
}

/**
 * What a session's clips say besides their exercises (pure): the weekday of its first recording (or of `day`, the
 * session's creator-local date) and a day word in a clip or folder name ("push day 2.mov" → "Push"). Helps
 * matchSplitDay tell apart days that train the same muscles.
 */
export function sessionHints(clips: ReadonlyArray<{ recordedAt: string | null; name: string | null; folder: string | null }>, timeZone?: string, day?: string | null): SessionHints {
  const first = clips
    .map((c) => c.recordedAt)
    .filter((x): x is string => !!x && Date.parse(x) > 0)
    .sort()[0];
  const weekday = day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? WEEKDAYS[weekdayIndex(day)]! : weekdayOf(first, timeZone);
  const dayWord = clips.map((c) => dayNameFromText(c.name)).find(Boolean) ?? clips.map((c) => dayNameFromText(c.folder)).find(Boolean) ?? null;
  return { weekday, dayWord };
}

/**
 * A day's name and muscles from its sets per exercise id (pure): the split day it fits (its exercises and muscles,
 * plus the session's weekday and clip names; with that day's muscles), else inferred from the exercises ("Push",
 * "Back & Biceps"; "Gym" when nothing is known).
 */
export function dayNameFor(sets: ReadonlyArray<{ id: string; sets: number }>, split?: GymSplit | null, hints: SessionHints = {}): { name: string; muscles: Muscle[]; splitIndex: number } {
  const i = split?.split.length ? matchSplitDay(split.split, sets, hints) : -1;
  if (i >= 0) return { name: split!.split[i]!.name, muscles: [...split!.split[i]!.muscles].slice(0, 4), splitIndex: i };
  return { name: inferDay(sets)?.name ?? "Gym", muscles: dayMuscles(sets, 3), splitIndex: -1 };
}
const nameDay = (xs: readonly SessionExercise[], split: GymSplit | null | undefined, hints: SessionHints = {}) => dayNameFor(setsOf(xs), split, hints);

/** The name drawn for an exercise: the creator's own (from the split, the matched day's first), else the vocabulary's. Pure. */
export function labelNamer(split: GymSplit | null | undefined, splitIndex = -1): (ex: Exercise) => string {
  const names = split?.split.length ? splitExerciseNames(split.split, splitIndex) : new Map<string, string>();
  return (ex) => names.get(ex.id) ?? ex.name;
}

/** A day breakdown's exercise label: the name, then "S × R" when both are known and wanted. Pure. */
export function exerciseLabel(name: string, sets: number | null | undefined, reps: number | null | undefined, setsReps = true): string {
  return setsReps && sets != null && sets > 0 && reps != null && reps > 0 ? `${name}\n${sets} × ${reps}` : name;
}

/** The best pose window (steady, bright) of `len` (down to `minLen`) not yet used, or null. */
function poseWindow(facts: readonly ClipFacts[], len: number, minLen: number, used: Used, exclude: Set<string> = new Set()): { f: ClipFacts; w: Span } | null {
  let best: { f: ClipFacts; w: Span; s: number } | null = null;
  for (const f of facts) {
    if (exclude.has(f.mediaId)) continue;
    for (const p of f.posing) {
      const L = Math.min(len, p[1] - p[0]);
      if (L < minLen - 1e-6) continue;
      const w = windowIn(f, p, L, { steady: true, used });
      if (!w) continue;
      const s = -meanOf(f.motion, f.fps, w[0], w[1]) + meanOf(f.luma, f.fps, w[0], w[1]) / 255 + (w[1] - w[0]) * 0.01;
      if (!best || s > best.s + 1e-9) best = { f, w, s };
    }
  }
  return best ? { f: best.f, w: best.w } : null;
}

/** The hardest rep window of `len` not yet used (any clip), or null. */
function repWindow(facts: readonly ClipFacts[], len: number, used: Used, exclude: Set<string> = new Set()): { f: ClipFacts; w: Span } | null {
  let best: { f: ClipFacts; w: Span; s: number } | null = null;
  for (const f of facts) {
    if (exclude.has(f.mediaId)) continue;
    for (const s of f.sets) {
      const w = windowIn(f, [s.a, s.b], len, { boundaries: s.boundaries, used });
      if (!w) continue;
      const sc = meanOf(f.motion, f.fps, w[0], w[1]);
      if (!best || sc > best.s + 1e-9) best = { f, w, s: sc };
    }
  }
  return best ? { f: best.f, w: best.w } : null;
}

// ---------- 2) Day breakdown ----------

export interface DayBreakdownInput extends PlanCommon {
  /** The session's real set count per exercise id (the job counts the day's clips); absent = the clips given. */
  setCounts?: Record<string, number> | null;
  /**
   * Clips a live gym edit shows (the job looks them up): an exercise's shot and the hook come from its other sets when
   * it has one, so the night's gym edit and day breakdown never show the same set. The top-up can only guess which set
   * the planner takes (sets of 8 s and more tie, and the pick among ties is seeded), so the plan has the last word.
   */
  avoidClips?: readonly string[] | null;
}

/**
 * One session: a 3–4 s hook (a pose, else the hardest rep shot) under "<Day> Day" from frame 0; then each exercise
 * (5–7, at least 4) as one continuous 6–8 s clean-rep shot of its best set, labelled at 80 % height 0.3 s after the
 * cut (name + "S × R"); an optional 3–5 s pose outro with no text. 35–60 s.
 */
export function planDayBreakdown(input: DayBreakdownInput): TemplatePlan {
  const rng = seededRandom(input.seed);
  const D = { ...DAY_BREAKDOWN, ...DEFAULT_TEMPLATE_PARAMS["day-breakdown"], ...(input.params as Partial<TemplateParamsMap["day-breakdown"]> | null | undefined) };
  const minHookS = Math.min(DAY_BREAKDOWN.minHookS, D.hookS);
  const minOutroS = Math.min(DAY_BREAKDOWN.minOutroS, D.outroS);
  const o = input.options;
  const facts = clipFacts(input.clips, input.rules);
  const avoid = new Set(input.avoidClips ?? []);
  const all = sessionExercises(facts, D.minShotS, input.setCounts, rng, avoid);
  if (!facts.some((f) => f.exercise))
    throw new AutoEditPlanError(
      "Couldn't tell which exercises these clips show, so there's no day breakdown to make. Exercise names come from the AI labels (ANTHROPIC_API_KEY) or from clip names like “Bench press”.",
    );
  let xs = all.filter((x) => x.best);
  if (xs.length < D.minExercises) {
    const names = all.map((x) => x.ex.name).join(", ");
    throw new AutoEditPlanError(
      `A day breakdown needs at least ${D.minExercises} different exercises with a clean set each (${D.minShotS}+ seconds of reps). This session has ${xs.length}${names ? ` (seen: ${names})` : ""}.`,
    );
  }
  if (xs.length > D.maxExercises) {
    const keep = new Set([...xs].sort((a, b) => b.best!.s.b - b.best!.s.a + b.best!.s.effort / 5 - (a.best!.s.b - a.best!.s.a + a.best!.s.effort / 5) || a.first - b.first).slice(0, D.maxExercises));
    xs = xs.filter((x) => keep.has(x));
  }
  const used: Used = new Map();
  const n = xs.length;
  // Pose hook/outro when the session has poses; the length decides the shot length per exercise.
  const hookPose = poseWindow(facts, D.hookS, minHookS, used);
  if (hookPose) markUsed(used, hookPose.f.mediaId, hookPose.w[0], hookPose.w[1]);
  const outroPose = o.outro ? poseWindow(facts, D.outroS, minOutroS, used) : null;
  if (outroPose) markUsed(used, outroPose.f.mediaId, outroPose.w[0], outroPose.w[1]);
  const hookLen = hookPose ? hookPose.w[1] - hookPose.w[0] : D.hookS;
  const outroLen = outroPose ? outroPose.w[1] - outroPose.w[0] : 0;
  let L = (D.shotS[0] + D.shotS[1]) / 2; // 7 s with the spec's 6–8
  if (hookLen + n * L + outroLen < D.lengthS[0]) L = Math.min(D.shotS[1], (D.lengthS[0] - hookLen - outroLen) / n);
  if (hookLen + n * L + outroLen > D.lengthS[1]) L = Math.max(D.shotS[0], (D.lengthS[1] - hookLen - outroLen) / n);
  const shots: Array<{ mediaId: string; inS: number; outS: number; x?: SessionExercise }> = [];
  for (const x of xs) {
    const { f, s } = x.best!;
    const len = Math.min(L, s.b - s.a);
    const w = windowIn(f, [s.a, s.b], len, { boundaries: s.boundaries, snapOut: len >= D.shotS[0] ? 0.5 : undefined, maxLen: D.shotS[1], used, rng });
    if (!w) continue;
    markUsed(used, f.mediaId, w[0], w[1]);
    shots.push({ mediaId: f.mediaId, inS: w[0], outS: w[1], x });
  }
  if (shots.length < D.minExercises) throw new AutoEditPlanError(`A day breakdown needs at least ${D.minExercises} different exercises with a clean set each; only ${shots.length} fit.`);
  // Hook: the pose, else the hardest rep shot left over (never the frames an exercise shot uses).
  const hook = hookPose ?? (avoid.size ? repWindow(facts, D.hookS, used, avoid) : null) ?? repWindow(facts, D.hookS, used);
  if (hook && !hookPose) markUsed(used, hook.f.mediaId, hook.w[0], hook.w[1]);
  const seq = [...(hook ? [{ mediaId: hook.f.mediaId, inS: hook.w[0], outS: hook.w[1] }] : []), ...shots, ...(outroPose ? [{ mediaId: outroPose.f.mediaId, inS: outroPose.w[0], outS: outroPose.w[1] }] : [])];
  const tl = timeline(seq);
  const named = nameDay(xs, input.split, sessionHints(facts, input.timeZone));
  const nameOf = labelNamer(input.split, named.splitIndex);
  const title = dayTitle(named.name);
  const firstCut = tl.ends[0]!;
  const T = tl.total;
  const texts: EdlText[] = [text(title, 0, firstCut, D.titleY, TEMPLATE_TEXT.dayTitle.size)];
  if (o.subtitle) texts.push(text("Full Workout", 0, firstCut, r3(D.titleY + (TEMPLATE_TEXT.daySubtitle.y - TEMPLATE_TEXT.dayTitle.y)), TEMPLATE_TEXT.daySubtitle.size));
  const exercises: TemplateExerciseInfo[] = [];
  const offset = hook ? 1 : 0;
  shots.forEach((sh, i) => {
    const x = sh.x!;
    const label = exerciseLabel(nameOf(x.ex), x.sets, x.reps, o.setsReps);
    const start = tl.starts[i + offset]!;
    const end = tl.ends[i + offset]!;
    texts.push(text(label, Math.min(end - 0.1, start + D.labelDelayS), end, D.labelY, TEMPLATE_TEXT.dayLabel.size));
    exercises.push({ id: x.ex.id, name: nameOf(x.ex), sets: x.sets, reps: x.reps, label });
  });
  const sound = bed(o, input.soundId);
  const edl = finish({
    v: 1,
    fit: "fill",
    clips: tl.clips,
    texts,
    sound,
    originalVolume: originalVolume(sound),
    coverS: r3(Math.min(1, firstCut / 2)),
    ...(o.grade ? { grade: "moody" as const } : {}),
  });
  return { edl, info: { template: "day-breakdown", title, dayName: named.name, muscles: named.muscles, exercises, durationS: T } };
}

// ---------- 3) Split breakdown ----------

export interface SplitBreakdownInput extends PlanCommon {
  /** Per session key (templateSessions): the session's real set count per exercise id; absent = the clips given. */
  sessionSetCounts?: Record<string, Record<string, number>> | null;
}

/** The clips grouped into sessions (sessions.ts groupSessions: capture day, a gap over 3 h starts a new one). Pure. */
export function templateSessions(clips: readonly TemplateClip[], opts: { timeZone?: string } = {}): Session[] {
  const pool: PoolClip[] = clips.map((c) => ({
    mediaId: c.mediaId.toLowerCase(),
    videoType: c.videoType ?? "workout",
    recordedAt: c.createdAt ?? "1970-01-01T00:00:00.000Z",
    name: c.name ?? null,
    folder: c.folder ?? null,
    durationS: c.durationS,
    posterKey: null,
  }));
  return groupSessions(pool, { timeZone: opts.timeZone });
}

/**
 * N = 3–6 training days (sessions with ≥ 2 usable exercises), in the split's order (or by date): "My N-Day Workout
 * Split" from frame 0 over a 2-shot hook (1.2–1.4 s each); per day "Day N" with a white muscle pill under it for the
 * whole section, 2–5 flashes of 1.2–2.0 s (different exercises), and a running "N – CHEST" tally in the lower third
 * (the day's real set counts). Ends on the last set held 1.5 s. 25–32 s for 6 days (cap 35).
 */
export function planSplitBreakdown(input: SplitBreakdownInput): TemplatePlan {
  const rng = seededRandom(input.seed);
  const o = input.options;
  const S = { ...SPLIT_BREAKDOWN, ...DEFAULT_TEMPLATE_PARAMS["split-breakdown"], ...(input.params as Partial<TemplateParamsMap["split-breakdown"]> | null | undefined) };
  const facts = clipFacts(input.clips, input.rules);
  const byId = new Map(facts.map((f) => [f.mediaId, f]));
  const sessions = templateSessions(input.clips, { timeZone: input.timeZone })
    .map((s) => {
      const fs = s.clips.map((c) => byId.get(c.mediaId)).filter((f): f is ClipFacts => !!f);
      const xs = sessionExercises(fs, S.flashS[0], input.sessionSetCounts?.[s.key], rng).filter((x) => x.best);
      return { s, fs, xs, at: Math.min(...fs.map((f) => Date.parse(f.recordedAt ?? "") || 0)), hints: sessionHints(fs, input.timeZone, s.day) };
    })
    .filter((d) => d.xs.length >= S.minExercises);
  if (sessions.length < S.minDays) {
    throw new AutoEditPlanError(
      `A split breakdown needs at least ${S.minDays} training days with ${S.minExercises} different exercises each (recognised from the AI labels or clip names). These clips have ${sessions.length}.`,
    );
  }
  // Which days, in which order: one session per split day (the newest that fits it), in the split's order; else
  // (no split, or fewer than 3 days fit it) the newest sessions, oldest first.
  let chosen: typeof sessions = [];
  const split = input.split?.split.length ? input.split : null;
  if (split) {
    const fits = sessions.map((d) => ({ d, i: matchSplitDay(split.split, setsOf(d.xs), d.hints) }));
    for (let i = 0; i < split.split.length; i++) {
      const hit = fits.filter((x) => x.i === i && !chosen.includes(x.d)).sort((a, b) => b.d.at - a.d.at)[0];
      if (hit) chosen.push(hit.d);
    }
    chosen = chosen.slice(0, S.maxDays);
  }
  if (chosen.length < S.minDays) chosen = [...sessions].sort((a, b) => b.at - a.at).slice(0, S.maxDays).sort((a, b) => a.at - b.at);
  const N = chosen.length;

  // Flashes per day: a budget of ~4.4 s a day, 2–5 flashes of 1.2–2.0 s, different exercises (recording order).
  const used: Used = new Map();
  const hookTotal = S.hooks * S.hookShotS;
  const target = Math.min(S.capS, hookTotal + N * S.perDayS);
  const perDay = (target - hookTotal) / N;
  const plan = chosen.map((d, di) => {
    const f = clamp(Math.round(perDay / 1.5), S.flashes[0], Math.min(S.flashes[1], d.xs.length));
    const L = snap(clamp(perDay / f, S.flashS[0], S.flashS[1]));
    const pickX = [...d.xs]
      .sort((a, b) => b.best!.s.effort + (b.best!.s.b - b.best!.s.a) / 4 - (a.best!.s.effort + (a.best!.s.b - a.best!.s.a) / 4) || a.first - b.first)
      .slice(0, f)
      .sort((a, b) => a.first - b.first);
    const flashes: Array<{ mediaId: string; inS: number; outS: number; x: SessionExercise }> = [];
    pickX.forEach((x, k) => {
      const last = di === N - 1 && k === pickX.length - 1;
      const len = last ? S.lastS : L;
      const { f: cf, s } = x.best!;
      const w = windowIn(cf, [s.a, s.b], Math.min(len, s.b - s.a), { boundaries: s.boundaries, used, rng });
      if (!w) return;
      markUsed(used, cf.mediaId, w[0], w[1]);
      flashes.push({ mediaId: cf.mediaId, inS: w[0], outS: w[1], x });
    });
    return { d, flashes };
  });
  if (plan.some((p) => p.flashes.length < S.minExercises)) {
    const short = plan.filter((p) => p.flashes.length < S.minExercises).length;
    throw new AutoEditPlanError(`A split breakdown needs ${S.minExercises} different exercises per day; ${short} of the days didn't have enough clean reps left.`);
  }

  // Hook: two poses, else the two hardest rep shots not shown later (different clips when possible).
  const hookShots: Array<{ mediaId: string; inS: number; outS: number }> = [];
  const taken = new Set<string>();
  for (let h = 0; h < S.hooks; h++) {
    const w = poseWindow(facts, S.hookShotS, S.flashS[0], used, taken) ?? repWindow(facts, S.hookShotS, used, taken) ?? repWindow(facts, S.hookShotS, used) ?? repWindow(facts, S.hookShotS, new Map(), taken);
    if (!w) break;
    markUsed(used, w.f.mediaId, w.w[0], w.w[1]);
    taken.add(w.f.mediaId);
    hookShots.push({ mediaId: w.f.mediaId, inS: w.w[0], outS: w.w[1] });
  }

  const shots = [...hookShots, ...plan.flatMap((p) => p.flashes)];
  const tl = timeline(shots);
  const T = tl.total;
  const title = `My ${N}-Day Workout Split`;
  const hookEnd = hookShots.length ? tl.ends[hookShots.length - 1]! : Math.min(1.5, tl.ends[0]!);
  const texts: EdlText[] = [text(title, 0, hookEnd, S.titleY, TEMPLATE_TEXT.splitTitle.size, { bg: "outline" })];
  const days: TemplateDayInfo[] = [];
  let idx = hookShots.length;
  plan.forEach((p, di) => {
    const first = idx;
    const lastIdx = idx + p.flashes.length - 1;
    const dayStart = Math.max(tl.starts[first]!, hookShots.length ? 0 : hookEnd);
    const dayEnd = tl.ends[lastIdx]!;
    const named = nameDay(p.d.xs, split, p.d.hints);
    const muscles = named.muscles.length ? named.muscles : dayMuscles(setsOf(p.d.xs), 3);
    texts.push(text(`Day ${di + 1}`, dayStart, dayEnd, S.headerY, TEMPLATE_TEXT.splitHeader.size, { bg: "outline" }));
    if (muscles.length)
      texts.push(text(muscles.join(" / "), dayStart, dayEnd, r3(S.headerY + (TEMPLATE_TEXT.splitPill.y - TEMPLATE_TEXT.splitHeader.y)), TEMPLATE_TEXT.splitPill.size, { bg: "box", bgColor: "#FFFFFF", color: "#000000" }));
    // The running tally: a line per muscle as its first exercise flashes, with the day's real set count for it.
    const counts = new Map(muscleSets(setsOf(p.d.xs)).map((m) => [m.muscle, m.sets]));
    const lines: string[] = [];
    if (o.tally) {
      p.flashes.forEach((fl, k) => {
        const m = fl.x.ex.primary;
        const nSets = counts.get(m);
        if (!nSets || lines.some((l) => l.endsWith(` ${m.toUpperCase()}`)) || lines.length >= TEMPLATE_TEXT.tally.maxLines) return;
        const line = tallyLine(nSets, m);
        texts.push(text(line, tl.starts[first + k]!, dayEnd, r3(S.tallyY0 + lines.length * TEMPLATE_TEXT.tally.step), TEMPLATE_TEXT.tally.size, { bg: "outline" }));
        lines.push(line);
      });
    }
    const nameOf = labelNamer(split, named.splitIndex);
    days.push({ n: di + 1, day: p.d.s.day, name: named.name, muscles, exercises: p.flashes.map((fl) => nameOf(fl.x.ex)), tally: lines });
    idx = lastIdx + 1;
  });
  const sound = bed(o, input.soundId);
  const edl = finish({
    v: 1,
    fit: "fill",
    clips: tl.clips,
    texts,
    sound,
    originalVolume: originalVolume(sound),
    coverS: r3(Math.min(0.4, hookEnd / 2)),
    ...(o.grade ? { grade: "moody" as const } : {}),
  });
  return { edl, info: { template: "split-breakdown", title, days, durationS: T } };
}

/** Plans one template edit (the job's entry point). */
export function planTemplate(template: GymTemplate, input: GymEditInput & DayBreakdownInput & SplitBreakdownInput): TemplatePlan {
  if (template === "gym-edit") return planGymEdit(input);
  if (template === "day-breakdown") return planDayBreakdown(input);
  return planSplitBreakdown(input);
}

// ---------- Kept takes: talking (yap/trading) and day-breakdown overlay mode (a finished full log) ----------

/** The most a kept take may run (Instagram Reels and YouTube Shorts take up to 3 minutes; TikTok more). */
export const KEPT_TAKE_MAX_S = EDL_LIMITS.maxLongDurationS;

/**
 * In and out points without the dead air at the head and the tail (pure): a silence touching the start (or the end)
 * is cut down to `keepS`. Nothing else is cut. When trimming would leave under 3 s, the whole take stays.
 */
export function trimDeadAir(durationS: number, silences: ReadonlyArray<{ start: number; end: number }>, keepS = 0.3): [number, number] {
  const end = r3(Math.max(0, durationS - END_SAFETY_S));
  let inS = 0;
  let outS = end;
  const head = silences.find((x) => x.start <= 0.05 && x.end > 0.05);
  if (head) inS = Math.max(0, head.end - keepS);
  const tail = [...silences].reverse().find((x) => x.end >= durationS - 0.1 && x.start < durationS - 0.05);
  if (tail) outS = Math.min(end, tail.start + keepS);
  if (outS - inS < EDL_LIMITS.minDurationS) return [0, end];
  return [snap(inS), r3(Math.min(end, snap(outS)))];
}

const tooLong = (T: number) =>
  new AutoEditPlanError(
    `This take runs ${Math.floor(T / 60)}:${String(Math.round(T % 60)).padStart(2, "0")}, longer than the 3 minutes Instagram Reels and YouTube Shorts take. Trim it in Studio first.`,
  );

export interface TalkingInput {
  clip: { mediaId: string; durationS: number };
  /** The take's silent stretches (silence.ts). */
  silences: ReadonlyArray<{ start: number; end: number }>;
  style: TalkingStyle;
  /** The bed the job resolved from style.bed (null = none). */
  soundId?: string | null;
  /** A hook line (only drawn with style.hookText). */
  hook?: string | null;
  params?: Partial<TemplateParamsMap["talking"]> | null;
}

/**
 * Talking (yap / trading, F33): the whole take, dead air trimmed at the head and tail (≤ 0.3 s kept), the voice
 * polished (EDL audio "voice": highpass, gentle compression, −14 LUFS) and an optional very quiet ambient bed
 * (style.bedDb under the voice, ducked). No other cuts. Optional hook text at the top, off by default.
 */
export function planTalking(input: TalkingInput): TemplatePlan {
  const P = { ...DEFAULT_TEMPLATE_PARAMS.talking, ...(input.params ?? {}) };
  const st = input.style;
  const [inS, outS] = st.trim ? trimDeadAir(input.clip.durationS, input.silences, P.keepSilenceS) : [0, r3(input.clip.durationS - END_SAFETY_S)];
  const T = r3(outS - inS);
  if (T > KEPT_TAKE_MAX_S) throw tooLong(T);
  const texts: EdlText[] = [];
  const hook = (input.hook ?? "").replace(/\s+/g, " ").trim();
  if (st.hookText && hook) texts.push(text(hook.slice(0, EDL_LIMITS.maxTextChars), 0, Math.min(3, T), 0.2, 0.065));
  const sound: Edl["sound"] = st.bed.mode === "library" && input.soundId ? { soundId: input.soundId.toLowerCase(), offsetS: 0, volume: bedVolume(st.bedDb) } : null;
  const edl = finish({
    v: 1,
    fit: "fill",
    clips: [{ mediaId: input.clip.mediaId.toLowerCase(), inS, outS, speed: 1 }],
    texts,
    sound,
    originalVolume: 1,
    coverS: r3(Math.min(1, T / 2)),
    audio: "voice",
    ...(T > EDL_LIMITS.maxDurationS ? { long: true as const } : {}),
  });
  return { edl, info: { template: "talking", title: null, trimmedS: [r3(inS), r3(input.clip.durationS - outS)], durationS: T } };
}

export interface DayOverlayInput extends Omit<DayBreakdownInput, "clips"> {
  /** The one finished full log (its motion profile gives the reps per segment). */
  clip: TemplateClip;
  /** Its internal hard cuts (silence.ts measureScenes), seconds. */
  cuts: readonly number[];
  silences: ReadonlyArray<{ start: number; end: number }>;
  /** Vision frames at the segments' middles (exercise ids), cached per file; absent = names only. */
  segmentFrames?: readonly VisionFrame[] | null;
}

/** A finished log qualifies for overlay mode: one clip over 30 s with at least one internal cut. Pure. */
export const OVERLAY_MIN_S = 30;
export function isOverlayCandidate(durationS: number, cuts: readonly number[]): boolean {
  return durationS > OVERLAY_MIN_S && cuts.some((c) => c > 1 && c < durationS - 1);
}

/** The middle of each segment between the internal cuts (where the overlay's vision frames are taken). Pure. */
export function segmentMidpoints(durationS: number, cuts: readonly number[], max = 24): number[] {
  const pts = [0, ...cuts.filter((c) => c > 0.5 && c < durationS - 0.5), durationS];
  const mids: number[] = [];
  for (let i = 1; i < pts.length; i++) mids.push(r3((pts[i - 1]! + pts[i]!) / 2));
  if (mids.length <= max) return mids;
  const step = mids.length / max;
  return Array.from({ length: max }, (_, k) => mids[Math.floor(k * step)]!);
}

/**
 * Day breakdown, overlay mode (F33): a finished full workout log with a voiceover stays whole (dead head/tail
 * trimmed, original audio untouched, no bed): the day's title from frame 0 (until the first internal cut, at most
 * overlayTitleMaxS) and an exercise label over each internal segment (vision label per segment; S × R only when the
 * rep rhythm gives R). Up to 180 s (EDL `long`).
 */
export function planDayOverlay(input: DayOverlayInput): TemplatePlan {
  const D = { ...DEFAULT_TEMPLATE_PARAMS["day-breakdown"], ...(input.params as Partial<TemplateParamsMap["day-breakdown"]> | null | undefined) };
  const o = input.options;
  const c = input.clip;
  const fps = c.fps && c.fps > 0 ? c.fps : 10;
  const [inS, outS] = trimDeadAir(c.durationS, input.silences, 0.3);
  const T = r3(outS - inS);
  if (T > KEPT_TAKE_MAX_S) throw tooLong(T);
  const pts = [inS, ...input.cuts.filter((x) => x > inS + 0.5 && x < outS - 0.5), outS];
  if (pts.length < 3) throw new AutoEditPlanError("This video has no cuts between exercises, so there's nothing to label. Make a day breakdown from the separate clips instead.");
  // Per segment: its exercise (the frames inside it) and its reps (the longest clean stretch's rhythm).
  const segs = pts.slice(1).map((b, i) => {
    const a = pts[i]!;
    const ex = clipExercise((input.segmentFrames ?? []).filter((f) => f.t >= a && f.t < b));
    const i0 = Math.max(0, Math.floor(a * fps));
    const i1 = Math.min(c.motion.length, Math.ceil(b * fps));
    const st = i1 - i0 > 2 * fps ? repStretches(c.motion.slice(i0, i1), fps).filter((x) => x.reps != null) : [];
    const longest = [...st].sort((x, y) => y.b - y.a - (x.b - x.a))[0];
    return { a, b, ex, reps: longest?.reps ?? null };
  });
  // Consecutive segments of the same exercise share one label; S = its segments (sets), R = their median reps.
  const per = new Map<string, { ex: Exercise; sets: number; reps: number[] }>();
  for (const sg of segs) {
    if (!sg.ex) continue;
    const cur = per.get(sg.ex.id) ?? { ex: sg.ex, sets: 0, reps: [] };
    cur.sets++;
    if (sg.reps != null && sg.reps >= 1 && sg.reps <= 30) cur.reps.push(sg.reps);
    per.set(sg.ex.id, cur);
  }
  const spans: Array<{ a: number; b: number; ex: Exercise }> = [];
  for (const sg of segs) {
    if (!sg.ex) continue;
    const last = spans[spans.length - 1];
    if (last && last.ex.id === sg.ex.id && Math.abs(last.b - sg.a) < 1e-6) last.b = sg.b;
    else spans.push({ a: sg.a, b: sg.b, ex: sg.ex });
  }
  const sets = [...per.values()].map((x) => ({ id: x.ex.id, sets: x.sets }));
  const named = sets.length ? dayNameFor(sets, input.split, sessionHints([{ recordedAt: c.createdAt ?? null, name: c.name ?? null, folder: c.folder ?? null }], input.timeZone)) : null;
  const nameOf = labelNamer(input.split, named?.splitIndex ?? -1);
  const dayName = named?.name ?? dayNameFromText(c.name) ?? dayNameFromText(c.folder);
  const title = dayName ? dayTitle(dayName) : "Full Workout";
  const firstCut = r3(pts[1]! - inS);
  const texts: EdlText[] = [text(title, 0, Math.min(firstCut, D.overlayTitleMaxS, T), D.titleY, TEMPLATE_TEXT.dayTitle.size)];
  if (o.subtitle && dayName) texts.push(text("Full Workout", 0, Math.min(firstCut, D.overlayTitleMaxS, T), r3(D.titleY + (TEMPLATE_TEXT.daySubtitle.y - TEMPLATE_TEXT.dayTitle.y)), TEMPLATE_TEXT.daySubtitle.size));
  const exercises: TemplateExerciseInfo[] = [];
  for (const sp of spans.slice(0, EDL_LIMITS.maxTexts - texts.length)) {
    const x = per.get(sp.ex.id)!;
    const R = x.reps.length ? [...x.reps].sort((p, q) => p - q)[Math.floor((x.reps.length - 1) / 2)]! : null;
    const label = exerciseLabel(nameOf(sp.ex), x.sets, R, o.setsReps);
    const start = r3(sp.a - inS);
    const end = r3(sp.b - inS);
    texts.push(text(label, Math.min(end - 0.1, start + D.labelDelayS), end, D.labelY, TEMPLATE_TEXT.dayLabel.size));
    if (!exercises.some((e) => e.id === sp.ex.id)) exercises.push({ id: sp.ex.id, name: nameOf(sp.ex), sets: x.sets, reps: R, label });
  }
  const edl = finish({
    v: 1,
    fit: "fill",
    clips: [{ mediaId: c.mediaId.toLowerCase(), inS, outS, speed: 1 }],
    texts,
    sound: null,
    originalVolume: 1,
    coverS: r3(Math.min(1, T / 2)),
    long: true,
    ...(o.grade ? { grade: "moody" as const } : {}),
  });
  return {
    edl,
    info: { template: "day-breakdown", mode: "overlay", title, dayName: dayName ?? null, muscles: named?.muscles ?? [], exercises, trimmedS: [r3(inS), r3(c.durationS - outS)], durationS: T },
  };
}
