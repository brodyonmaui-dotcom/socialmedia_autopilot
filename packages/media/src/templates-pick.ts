/**
 * Template-aware auto-pick (F33, docs/design/F33.md). What "Make edits" and the daily top-up would make for a
 * template, from cached understanding only (motion profiles and vision labels in media_analysis; clip and folder
 * names): nothing is measured or labelled here, so the web's server actions may call it. No node:* imports.
 *
 *  - day breakdown: the latest session with ≥ 5 distinct exercises (its clips, plus its poses for the hook/outro);
 *  - split breakdown: the sessions of the last 10 days with ≥ 2 exercises each, 3–6 of them (the creator's split
 *    order, else by date), a few clips per distinct exercise each;
 *  - gym edit: the best single clips not used yet (a clean set of ≥ 4 reps when the motion is cached; else the
 *    longest clips of a session, and the job keeps the best one).
 * The job re-checks everything (it labels and measures what isn't cached) and fails in plain words when the footage
 * doesn't hold up.
 */
import { dayNameFromText, dayTitle, type Exercise } from "@autopilot/core";
import type { AutoEditDb, PoolClip, Session } from "./sessions.js";
import type { GymSplit, GymTemplate } from "./template-settings.js";
import { asSceneMap } from "./silence.js";
import { clipFacts, dayNameFor, exerciseLabel, GYM_EDIT, GYM_EDIT_SLACK_S, labelNamer, OVERLAY_MIN_S, sessionHints, SPLIT_BREAKDOWN, templateRules, type ClipFacts } from "./templates.js";
import { asVisionLabels, clipExercise, posingWindows, type VisionFrame } from "./vision.js";

/** Most sources one request may name (auto_edits check). */
const MAX_SOURCES = 40;
/** A day breakdown needs this many distinct exercises to be picked (the planner accepts 4). */
export const DAY_PICK_MIN_EXERCISES = 5;

/** What auto-pick knows about one pool clip. */
export interface PoolFacts {
  mediaId: string;
  exercise: Exercise | null;
  posing: boolean;
  /** Rep count of the longest clean stretch (cached motion only). */
  reps: number | null;
  /** Length of the longest clean stretch (seconds), null = motion not measured yet. */
  bestSetS: number | null;
  effort: number;
  measured: boolean;
  /** Internal hard cuts (cached scenes of a long take); null = not measured. */
  cuts: number | null;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** media_analysis.summary.motion read back (the same checks as motion.ts asMotionProfile; that file needs node). */
function motionOf(v: unknown): { fps: number; motion: number[]; luma: number[]; durationS: number } | null {
  if (!isObj(v) || v.v !== 1 || typeof v.fps !== "number" || !(v.fps > 0) || typeof v.durationS !== "number") return null;
  if (!Array.isArray(v.motion) || !Array.isArray(v.luma) || v.motion.length !== v.luma.length || v.motion.length < 2) return null;
  if (!v.motion.every((n) => typeof n === "number" && Number.isFinite(n))) return null;
  return { fps: v.fps, motion: v.motion as number[], luma: v.luma as number[], durationS: v.durationS };
}

/** Cached understanding of pool clips (one query). */
export async function loadPoolFacts(db: AutoEditDb, clips: readonly PoolClip[], opts: { minRepWindowS?: number } = {}): Promise<Map<string, PoolFacts>> {
  const out = new Map<string, PoolFacts>();
  if (!clips.length) return out;
  const { rows } = await db.query(
    `select m.id, m.r2_key,
            (select x.summary->'motion' from media_analysis x where x.media_id = m.id and x.summary ? 'motion' order by x.created_at desc limit 1) as motion,
            (select x.summary->'vision' from media_analysis x where x.media_id = m.id and x.summary ? 'vision' order by x.created_at desc limit 1) as vision,
            (select x.summary->'scenes' from media_analysis x where x.media_id = m.id and x.summary ? 'scenes' order by x.created_at desc limit 1) as scenes
       from media m where m.id = any($1::uuid[])`,
    [clips.map((c) => c.mediaId)],
  );
  const byId = new Map((rows as Array<Record<string, unknown>>).map((r) => [String(r.id), r]));
  const rules = templateRules({ minRepWindowS: opts.minRepWindowS });
  for (const c of clips) {
    const r = byId.get(c.mediaId);
    const frames: VisionFrame[] | null = asVisionLabels(r?.vision, typeof r?.r2_key === "string" ? r.r2_key : null)?.frames ?? null;
    const m = motionOf(r?.motion);
    let f: ClipFacts | null = null;
    if (m) {
      f =
        clipFacts(
          [{ mediaId: c.mediaId, durationS: c.durationS ?? m.durationS, motion: m.motion, luma: m.luma, fps: m.fps, createdAt: c.recordedAt, name: c.name, folder: c.folder, videoType: c.videoType === "physique" ? "physique" : "workout", vision: frames }],
          rules,
        )[0] ?? null;
    }
    const best = f?.sets.length ? [...f.sets].sort((a, b) => b.b - b.a - (a.b - a.a))[0]! : null;
    out.set(c.mediaId, {
      mediaId: c.mediaId,
      exercise: c.videoType === "physique" ? null : (f?.exercise ?? clipExercise(frames, c.name, c.folder)),
      posing: posingWindows(frames, c.durationS ?? m?.durationS ?? 0).length > 0,
      reps: f?.reps ?? null,
      bestSetS: m ? (best ? Math.round((best.b - best.a) * 100) / 100 : 0) : null,
      effort: best?.effort ?? 0,
      measured: !!m,
      cuts: (() => {
        const sc = asSceneMap(r?.scenes, typeof r?.r2_key === "string" ? r.r2_key : null);
        const d = c.durationS ?? m?.durationS ?? 0;
        return sc ? sc.cuts.filter((x) => x > 1 && x < d - 1).length : null;
      })(),
    });
  }
  return out;
}

export interface TemplatePickExercise {
  id: string;
  name: string;
  /** S: clips of it in the session. */
  sets: number;
  /** R: the median rep count of its measured clips (null = not measured yet). */
  reps: number | null;
  /** The label it would get ("Lat Pulldown\n4 × 10"). */
  label: string;
}

export interface TemplatePickDay {
  sessionKey: string;
  day: string;
  name: string;
  muscles: string[];
  exercises: string[];
}

/** One request a template's auto-pick would queue, and what it would show. */
export interface TemplatePickRequest {
  template: GymTemplate;
  videoType: "workout";
  sourceIds: string[];
  /** The (newest) session it comes from. */
  sessionKey: string;
  day: string;
  folder: string | null;
  /** "Push Day", "My 4-Day Workout Split", or null (gym edit). */
  title: string | null;
  exercises?: TemplatePickExercise[];
  days?: TemplatePickDay[];
  /** The clips the edit will most likely show (its best set per exercise, the pose): the top-up's gym edit avoids them. */
  likelyUsed: string[];
}

export interface TemplatePickResult {
  requests: TemplatePickRequest[];
  /** Why nothing (or less) was picked, in plain words; null when it made what it could. */
  reason: string | null;
}

const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : Math.round((s[m - 1]! + s[m]!) / 2);
};

/** Distinct exercises of a session (recording order) with their clips. */
function exercisesOf(s: Session, facts: Map<string, PoolFacts>): Array<{ ex: Exercise; ids: string[]; reps: number[] }> {
  const by = new Map<string, { ex: Exercise; ids: string[]; reps: number[] }>();
  for (const c of s.clips) {
    const f = facts.get(c.mediaId);
    if (!f?.exercise) continue;
    const cur = by.get(f.exercise.id) ?? { ex: f.exercise, ids: [], reps: [] };
    cur.ids.push(c.mediaId);
    if (f.reps != null && f.reps >= 1 && f.reps <= 30) cur.reps.push(f.reps);
    by.set(f.exercise.id, cur);
  }
  return [...by.values()];
}

const lastAt = (s: Session) => Math.max(...s.clips.map((c) => Date.parse(c.recordedAt)));

/**
 * The requests a template's auto-pick makes from the pool's sessions (pure, newest session first as groupSessions
 * returns them). `exclude` = clips another request of this run already took (the top-up's gym edit skips the day
 * breakdown's clips). `now` bounds the split's last 10 days.
 */
export function templatePickRequests(
  template: GymTemplate,
  sessions: readonly Session[],
  facts: Map<string, PoolFacts>,
  opts: { limit: number; now?: Date; split?: GymSplit | null; exclude?: ReadonlySet<string>; timeZone?: string },
): TemplatePickResult {
  const limit = Math.max(0, opts.limit);
  if (!limit) return { requests: [], reason: null };
  const hintsOf = (s: Pick<Session, "clips" | "day">) => sessionHints(s.clips.map((c) => ({ recordedAt: c.recordedAt, name: c.name, folder: c.folder })), opts.timeZone, s.day);
  const exclude = opts.exclude ?? new Set<string>();
  const live = sessions
    .map((s) => ({ ...s, clips: s.clips.filter((c) => !exclude.has(c.mediaId)) }))
    .filter((s) => s.clips.length);

  if (template === "day-breakdown") {
    let most = 0;
    // F33 overlay mode: a finished full log (one finished video over 30 s with internal cuts, or not measured yet) is a
    // day breakdown on its own. The newest footage wins, a log or a session.
    const isLog = (c: PoolClip) => c.role === "final" && c.videoType !== "physique" && (c.durationS ?? 0) > OVERLAY_MIN_S && (facts.get(c.mediaId)?.cuts ?? 1) > 0;
    const logs = live.flatMap((s) => s.clips.filter(isLog).map((c) => ({ c, s })));
    const newestSession = live.find((s) => exercisesOf({ ...s, clips: s.clips.filter((c) => !isLog(c)) }, facts).length >= DAY_PICK_MIN_EXERCISES);
    const newestLog = [...logs].sort((a, b) => Date.parse(b.c.recordedAt) - Date.parse(a.c.recordedAt))[0];
    if (newestLog && (!newestSession || Date.parse(newestLog.c.recordedAt) >= lastAt(newestSession))) {
      const c = newestLog.c;
      const f = facts.get(c.mediaId);
      const name = dayNameFromText(c.name) ?? dayNameFromText(c.folder) ?? (f?.exercise ? dayNameFor([{ id: f.exercise.id, sets: 1 }], opts.split, hintsOf({ ...newestLog.s, clips: [c] })).name : null);
      return {
        requests: [{ template, videoType: "workout", sourceIds: [c.mediaId], sessionKey: newestLog.s.key, day: newestLog.s.day, folder: newestLog.s.folder, title: name ? dayTitle(name) : "Full Workout", exercises: [], likelyUsed: [c.mediaId] }],
        reason: null,
      };
    }
    for (const s0 of live) {
      const s = { ...s0, clips: s0.clips.filter((c) => !isLog(c)) };
      const xs = exercisesOf(s, facts);
      most = Math.max(most, xs.length);
      if (xs.length < DAY_PICK_MIN_EXERCISES) continue;
      const known = new Set(xs.flatMap((x) => x.ids));
      const poses = s.clips.filter((c) => facts.get(c.mediaId)?.posing && !known.has(c.mediaId)).map((c) => c.mediaId);
      const rest = s.clips.filter((c) => !known.has(c.mediaId) && !poses.includes(c.mediaId) && c.videoType !== "physique").map((c) => c.mediaId);
      const keep = new Set([...known, ...poses, ...rest].slice(0, MAX_SOURCES));
      const sourceIds = s.clips.map((c) => c.mediaId).filter((id) => keep.has(id));
      const sets = xs.map((x) => ({ id: x.ex.id, sets: x.ids.length }));
      const named = dayNameFor(sets, opts.split, hintsOf(s));
      const name = named.name;
      const nameOf = labelNamer(opts.split, named.splitIndex);
      const exercises = xs.map((x) => {
        const reps = median(x.reps);
        return { id: x.ex.id, name: nameOf(x.ex), sets: x.ids.length, reps, label: exerciseLabel(nameOf(x.ex), x.ids.length, reps) };
      });
      const title = dayTitle(name);
      const best = (ids: string[]) => [...ids].sort((a, b) => (facts.get(b)?.bestSetS ?? 0) - (facts.get(a)?.bestSetS ?? 0) || (facts.get(b)?.effort ?? 0) - (facts.get(a)?.effort ?? 0))[0]!;
      const likelyUsed = [...xs.map((x) => best(x.ids)), ...poses.slice(0, 2)];
      return { requests: [{ template, videoType: "workout", sourceIds, sessionKey: s.key, day: s.day, folder: s.folder, title, exercises, likelyUsed }], reason: null };
    }
    return {
      requests: [],
      reason: live.length
        ? `No session has ${DAY_PICK_MIN_EXERCISES} different exercises yet (the most in one session: ${most}). Exercises are recognised from the AI labels or clip names like “Bench press”.`
        : "No gym clips are waiting to be edited.",
    };
  }

  if (template === "split-breakdown") {
    const nowMs = (opts.now ?? new Date()).getTime();
    const recent = live
      .filter((s) => nowMs - lastAt(s) <= SPLIT_BREAKDOWN.recentDays * 86_400_000)
      .map((s) => ({ s, xs: exercisesOf(s, facts) }))
      .filter((d) => d.xs.length >= SPLIT_BREAKDOWN.minExercises);
    if (recent.length < SPLIT_BREAKDOWN.minDays)
      return {
        requests: [],
        reason: `A split breakdown needs ${SPLIT_BREAKDOWN.minDays} training days with ${SPLIT_BREAKDOWN.minExercises}+ recognised exercises in the last ${SPLIT_BREAKDOWN.recentDays} days; there ${recent.length === 1 ? "is 1" : `are ${recent.length}`}.`,
      };
    let chosen: typeof recent = [];
    const split = opts.split?.split.length ? opts.split : null;
    if (split) {
      for (let i = 0; i < split.split.length; i++) {
        const hit = recent
          .filter((d) => !chosen.includes(d) && dayNameFor(d.xs.map((x) => ({ id: x.ex.id, sets: x.ids.length })), split, hintsOf(d.s)).splitIndex === i)
          .sort((a, b) => lastAt(b.s) - lastAt(a.s))[0];
        if (hit) chosen.push(hit);
      }
      chosen = chosen.slice(0, SPLIT_BREAKDOWN.maxDays);
    }
    if (chosen.length < SPLIT_BREAKDOWN.minDays) chosen = [...recent].sort((a, b) => lastAt(b.s) - lastAt(a.s)).slice(0, SPLIT_BREAKDOWN.maxDays).sort((a, b) => lastAt(a.s) - lastAt(b.s));
    // Per day: one clip per exercise first (the longest measured set), then more, within ~40 sources in total.
    const per = Math.max(SPLIT_BREAKDOWN.minExercises, Math.floor(MAX_SOURCES / chosen.length));
    const sourceIds: string[] = [];
    const days: TemplatePickDay[] = [];
    for (const d of chosen) {
      const ranked = d.xs.map((x) => [...x.ids].sort((a, b) => (facts.get(b)?.bestSetS ?? 0) - (facts.get(a)?.bestSetS ?? 0)));
      const take: string[] = [];
      for (let round = 0; take.length < per && ranked.some((ids) => ids.length > round); round++) for (const ids of ranked) if (ids[round] && take.length < per) take.push(ids[round]!);
      const order = new Map(d.s.clips.map((c, i) => [c.mediaId, i]));
      sourceIds.push(...take.sort((a, b) => order.get(a)! - order.get(b)!));
      const sets = d.xs.map((x) => ({ id: x.ex.id, sets: x.ids.length }));
      const named = dayNameFor(sets, split, hintsOf(d.s));
      const nameOf = labelNamer(split, named.splitIndex);
      days.push({ sessionKey: d.s.key, day: d.s.day, name: named.name, muscles: named.muscles, exercises: d.xs.map((x) => nameOf(x.ex)) });
    }
    const newest = [...chosen].sort((a, b) => lastAt(b.s) - lastAt(a.s))[0]!.s;
    return {
      requests: [
        { template, videoType: "workout", sourceIds: sourceIds.slice(0, MAX_SOURCES), sessionKey: newest.key, day: newest.day, folder: newest.folder, title: `My ${chosen.length}-Day Workout Split`, days, likelyUsed: [] },
      ],
      reason: null,
    };
  }

  // Gym edit: measured clips with a clean set of 4+ reps first (best first, each request with up to 2 runner-up
  // clips of the same session the job may fall back to), then unmeasured long clips (up to 3 of one session; the job
  // keeps the best set). Physique clips never.
  const requests: TemplatePickRequest[] = [];
  const sessionOf = new Map<string, Session>();
  for (const s of live) for (const c of s.clips) sessionOf.set(c.mediaId, s);
  const workout = live.flatMap((s) => s.clips.filter((c) => c.videoType !== "physique"));
  const good = workout
    .map((c) => ({ c, f: facts.get(c.mediaId) }))
    // The planner's floor (8 s, 0.5 s slack): a shorter best set would only make the job fail (or, before 2026-12-08, a 6 s edit).
    .filter((x) => x.f?.measured && (x.f.reps ?? 0) >= 4 && (x.f.bestSetS ?? 0) >= GYM_EDIT.minS - GYM_EDIT_SLACK_S)
    // F33 recency: the newest session first, its best clean set first.
    .sort((a, b) => lastAt(sessionOf.get(b.c.mediaId)!) - lastAt(sessionOf.get(a.c.mediaId)!) || Math.min(b.f!.reps!, 10) + b.f!.effort / 5 - (Math.min(a.f!.reps!, 10) + a.f!.effort / 5) || Date.parse(b.c.recordedAt) - Date.parse(a.c.recordedAt));
  const given = new Set<string>();
  for (const { c, f } of good) {
    if (requests.length >= limit) break;
    if (given.has(c.mediaId)) continue;
    const s = sessionOf.get(c.mediaId)!;
    const backups = good.filter((x) => x.c.mediaId !== c.mediaId && !given.has(x.c.mediaId) && sessionOf.get(x.c.mediaId) === s).slice(0, 2).map((x) => x.c.mediaId);
    const ids = [c.mediaId, ...backups];
    for (const id of ids) given.add(id);
    const order = new Map(s.clips.map((x, i) => [x.mediaId, i]));
    requests.push({
      template,
      videoType: "workout",
      sourceIds: ids.sort((a, b) => order.get(a)! - order.get(b)!),
      sessionKey: s.key,
      day: s.day,
      folder: s.folder,
      title: null,
      exercises: f!.exercise ? [{ id: f!.exercise.id, name: labelNamer(opts.split)(f!.exercise), sets: 1, reps: f!.reps, label: labelNamer(opts.split)(f!.exercise) }] : [],
      likelyUsed: [c.mediaId],
    });
  }
  for (const s of live) {
    if (requests.length >= limit) break;
    const unmeasured = s.clips
      .filter((c) => c.videoType !== "physique" && !given.has(c.mediaId) && !facts.get(c.mediaId)?.measured && (c.durationS ?? 0) >= 8)
      .sort((a, b) => (b.durationS ?? 0) - (a.durationS ?? 0))
      .slice(0, 3);
    if (unmeasured.length) requests.push({ template, videoType: "workout", sourceIds: unmeasured.map((c) => c.mediaId), sessionKey: s.key, day: s.day, folder: s.folder, title: null, exercises: [], likelyUsed: [] });
  }
  return {
    requests: requests.slice(0, limit),
    reason: requests.length ? null : workout.length ? "None of the waiting clips has a clean set of 4+ reps (about 8 seconds or longer)." : "No gym clips are waiting to be edited.",
  };
}
