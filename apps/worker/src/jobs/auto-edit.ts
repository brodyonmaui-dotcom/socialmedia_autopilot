// Auto-edit (F27, docs/design/F27.md), the worker side. Three things, all on our own tables (nothing is published,
// scheduled or approved), so they run in dry-run too:
//  - `auto-edit` tick (every minute, one job at a time): drains queued auto_edits one after another. Per request:
//    sources → motion profiles (cached in media_analysis.summary.motion) → the sound's beats (cached on sounds) →
//    plan (packages/media autoedit.ts) → runEdl (metadata stripped, location re-checked) → QA → poster + fingerprint
//    → a media row (role 'final', lifecycle 'review', video_type, derived_from = the first source) + a media_edits
//    row (kind 'auto', params = the EDL) so Studio can open it and lifecycle sync marks the sources used once posted.
//    Then one "Learn from examples" request, if any. Every ffmpeg step runs under the shared ffmpeg gate.
//  - `auto-edit-plan` cron (03:30 creator-local): when fewer than auto_edit_min_queue edits wait (settings, default 4,
//    0 = off; see autoEditQueueCount), queues auto-pick requests up to that number. They land in Review.
//  - F31: every request carries the editor rules it was queued with (auto_edits.rules). With requireReps /
//    avoidTransitions and ANTHROPIC_API_KEY, each source gets vision labels first (6 frames at 360 px from the
//    already-stripped library file, under the ffmpeg gate; Haiku; cached in media_analysis.summary.vision per file,
//    so never asked twice), and the minute tick labels a few auto-pick pool clips in the background while a type's
//    rules need them. Without the key the planner uses the motion rhythm alone.
//  - F33 templates (auto_edits.template: gym-edit / day-breakdown / split-breakdown): the same steps, but every
//    source gets vision labels when AI is set up (the exercise names and poses come from them; cached per file), a gym
//    edit's sound gets its drop measured once (cached in sounds.beat_drop), the day's real set counts come from the
//    session's clips, and packages/media templates.ts plans the EDL. Every text is linted (privacy rules) before the
//    render; the result's labels go to auto_edits.template_info. The 03:30 top-up makes 1 day breakdown + 1 gym edit
//    a day when there is footage and a split breakdown once a week (settings auto_edit_daily).
// No delete statement in this file; sources and sounds are only read.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import {
  analyzeSoundBeats,
  analyzeSoundDrop,
  asSceneMap,
  asSilenceMap,
  claimTemplateLearn,
  finishTemplateLearn,
  getTalkingStyle,
  getTemplateParams,
  isOverlayCandidate,
  measureScenes,
  measureSilences,
  planDayOverlay,
  planTalking,
  proposeTemplateParams,
  segmentMidpoints,
  talkingStyleOrDefault,
  templateMeasurement,
  templateParamsDiff,
  textFrameTimes,
  type FrameTexts,
  type SceneMap,
  type SilenceMap,
  asBeatGrid,
  asMotionProfile,
  asSoundDrop,
  autoEditSourceSql,
  AutoEditPlanError,
  clipExercise,
  getAutoEditDaily,
  getGymSplit,
  isEditTemplate,
  isGymTemplate,
  planTemplate,
  templateOptionsOrDefault,
  templateSessions,
  type EditTemplate,
  type GymTemplate,
  type SoundDrop,
  type StyleMusic,
  type TemplateClip,
  type TemplateInfo,
  claimStyleLearn,
  FFMPEG_MISSING_MESSAGE,
  finishStyleLearn,
  FixError,
  asVisionLabels,
  getAutoEditMinQueue,
  getEditorRules,
  getStyle,
  grabVisionFrames,
  loadAutoEditPool,
  rulesNeedWindows,
  rulesOrDefault,
  STYLE_TYPES,
  VISION_VERSION,
  hasBinary,
  hookFor,
  insertMediaRow,
  makeCoverPoster,
  measureExample,
  measureMotion,
  planAutoEdit,
  proposeStyle,
  queueAutoPick,
  runEdl,
  runQa,
  sha256File,
  styleDiff,
  styleOrDefault,
  studioFonts,
  summarizeExamples,
  withFfmpeg,
  type BeatGrid,
  type Edl,
  type ExampleMeasurement,
  type FixStats,
  type MediaStorage,
  type MotionProfile,
  type QaResult,
  type RunEdlInputs,
  type StyleMeasurement,
  type StyleType,
  type EditStyle,
  type EditorRules,
  type VisionFrame,
  type VisionFrameImage,
  type VisionLabels,
  pickSound,
  soundNeedFor,
  type SoundPickInput,
} from "@autopilot/media";
import { describeLearnedStyle, labelVisionFrames, lintText, readFrameTexts, type StyleAiDeps } from "@autopilot/research";
import { QUEUES } from "../queue.js";
import { raiseMediaConfigAlert, type Queryable } from "./media-common.js";
import { fingerprintNewMedia, type Fingerprinter } from "./media-fingerprint.js";

export const AUTO_EDIT_STORAGE_MISSING = "Storage (R2) is not set up in the worker, so auto edits can't be made";
export const AUTO_EDIT_STORAGE_ALERT = `Auto edits are paused: ${AUTO_EDIT_STORAGE_MISSING}. Set the R2_* env names.`;
export const AUTO_EDIT_FFMPEG_ALERT = `Auto edits are paused: ${FFMPEG_MISSING_MESSAGE}. Rebuild the worker image.`;
/** Library folder auto edits land in. */
export const AUTO_EDIT_FOLDER = "Auto edits";
export const AUTO_EDIT_PLAN_CRON = "30 3 * * *"; // 03:30 in TZ_CREATOR (pg-boss `tz`)
export const AUTO_EDIT_PLAN_NO_TZ_LINE = "[auto-edit-plan] TZ_CREATOR not set: the daily top-up is not scheduled";
const STALE_RUNNING = "2 hours";
/** At most this many edits per tick (the next tick carries on). */
const DRAIN_MAX = 10;

/** The ffmpeg side, injectable so the job's DB behaviour is testable without ffmpeg. */
export interface AutoEditRunner {
  motion(path: string): Promise<MotionProfile>;
  beats(path: string, durationS: number | null): Promise<BeatGrid>;
  render(edl: Edl, inputs: RunEdlInputs, opts: { timeoutMs?: number }): Promise<{ outPath: string; durationS: number; after: FixStats }>;
  qa(path: string): Promise<QaResult>;
  poster(path: string, jpg: string, opts: { durationS: number; coverS: number | null }): Promise<void>;
  example(path: string): Promise<ExampleMeasurement>;
  /** F31: six 360 px frames for the vision labels (default: grabVisionFrames); F33: at given times. */
  frames?(path: string, durationS: number, dir: string, times?: number[]): Promise<VisionFrameImage[]>;
  /** F33: the sound's drop (default: analyzeSoundDrop). */
  drop?(path: string): Promise<SoundDrop>;
  /** F33: a kept take's silent stretches (talking, overlay; default: measureSilences). */
  silences?(path: string): Promise<{ durationS: number; silences: Array<{ start: number; end: number }> }>;
  /** F33: a finished log's internal hard cuts (default: measureScenes). */
  scenes?(path: string): Promise<{ cuts: number[] }>;
}

export const ffmpegAutoEditRunner: AutoEditRunner = {
  motion: (p) => measureMotion(p),
  beats: (p, d) => analyzeSoundBeats(p, { durationS: d }),
  render: (edl, inputs, opts) => runEdl(edl, inputs, opts),
  qa: (p) => runQa(p),
  poster: (p, jpg, opts) => makeCoverPoster(p, jpg, opts),
  example: (p) => measureExample(p),
  frames: (p, d, dir, times) => grabVisionFrames(p, d, dir, { times }),
  drop: (p) => analyzeSoundDrop(p),
  silences: (p) => measureSilences(p),
  scenes: (p) => measureScenes(p),
};

export interface AutoEditDeps {
  db: Queryable;
  storage: MediaStorage | null;
  runner?: AutoEditRunner;
  env?: Record<string, string | undefined>;
  hasFfmpeg?: () => Promise<boolean>;
  timeoutMs?: number;
  log?: (line: string) => void;
  tmpDir?: () => string;
  /** Tests only: claim only these auto_edits ids. */
  onlyIds?: string[];
  now?: () => Date;
  fingerprint?: Fingerprinter;
  /** PRIVACY_BLOCKLIST terms: a hook from the analysis must pass the caption lint's privacy rules. */
  blocklist?: string[];
  /** ANTHROPIC_API_KEY: the learned style's one-paragraph description (optional). */
  anthropicKey?: string;
  /** Tests only: called inside the final transaction after each step (throw to test the rollback). */
  onStep?: (step: "media-row" | "media-edit") => Promise<void> | void;
  /** Tests: the AI client for the description and the vision labels. */
  aiClient?: StyleAiDeps["client"];
  /** F31: pool clips labelled per tick in the background (default 2; 0 = off). */
  visionPerTick?: number;
  /** F33: TZ_CREATOR (session days of a split breakdown); registerAutoEditJobs fills it. Never stored. */
  timeZone?: string;
}

export type AutoEditOutcome =
  | { kind: "idle" }
  | { kind: "done"; id: string; mediaId: string; edl: Edl }
  | { kind: "failed"; id: string; reason: string };

type Source = {
  id: string;
  r2_key: string;
  duration_s: string | number | null;
  source_path: string | null;
  recorded_at: Date | string;
  pillar: string | null;
  captured_at: Date | string | null;
  folder: string | null;
  video_type: string | null;
  role: string | null;
};
type Job = {
  id: string;
  video_type: StyleType;
  source_ids: string[];
  style: unknown;
  seed: number;
  replaces: string | null;
  rules: unknown;
  template: EditTemplate;
  template_options: unknown;
};

const fail = async (db: Queryable, id: string, reason: string) => {
  await db.query(`update auto_edits set status = 'failed', finished_at = now(), error = $2 where id = $1 and status = 'running'`, [id, reason]);
};

/** The newest cached motion profile of a clip (null = not measured yet). */
async function cachedMotion(db: Queryable, mediaId: string): Promise<MotionProfile | null> {
  const { rows } = await db.query(
    `select summary->'motion' as motion from media_analysis where media_id = $1 and summary ? 'motion' order by created_at desc limit 1`,
    [mediaId],
  );
  return asMotionProfile(rows[0]?.motion);
}

/** Cache a profile: merged into the clip's newest analysis row (S2 summaries keep their fields), else a new row. */
async function storeMotion(db: Queryable, mediaId: string, p: MotionProfile): Promise<void> {
  const upd = await db.query(
    `update media_analysis set summary = coalesce(summary, '{}'::jsonb) || jsonb_build_object('motion', $2::jsonb)
      where id = (select id from media_analysis where media_id = $1 order by created_at desc limit 1) returning id`,
    [mediaId, JSON.stringify(p)],
  );
  if (!upd.rows.length) await db.query(`insert into media_analysis (media_id, summary, model) values ($1, jsonb_build_object('motion', $2::jsonb), 'ffmpeg-motion')`, [mediaId, JSON.stringify(p)]);
}

/** The newest cached vision labels of a clip made from this file (null = not labelled yet, or another file). */
export async function cachedVision(db: Queryable, mediaId: string, fileKey: string): Promise<VisionLabels | null> {
  const { rows } = await db.query(
    `select summary->'vision' as vision from media_analysis where media_id = $1 and summary ? 'vision' order by created_at desc limit 1`,
    [mediaId],
  );
  return asVisionLabels(rows[0]?.vision, fileKey);
}

/** Cache labels: merged into the clip's newest analysis row (its other fields kept, the cost added), else a new row. */
async function storeVision(db: Queryable, mediaId: string, v: VisionLabels): Promise<void> {
  const upd = await db.query(
    `update media_analysis set summary = coalesce(summary, '{}'::jsonb) || jsonb_build_object('vision', $2::jsonb), cost_cents = cost_cents + $3
      where id = (select id from media_analysis where media_id = $1 order by created_at desc limit 1) returning id`,
    [mediaId, JSON.stringify(v), v.costCents],
  );
  if (!upd.rows.length)
    await db.query(`insert into media_analysis (media_id, summary, model, cost_cents) values ($1, jsonb_build_object('vision', $2::jsonb), $3, $4)`, [mediaId, JSON.stringify(v), v.model, v.costCents]);
}

/**
 * A clip's vision labels (F31): the cache for this file, else (with ANTHROPIC_API_KEY) six frames grabbed under the
 * ffmpeg gate from the library file (already stripped of metadata) and labelled by Haiku, then cached, also when the
 * reply was unusable (empty frames), so the same file is never asked about twice. null = no key, over the monthly
 * cap, or the frames couldn't be read: the planner then goes by the motion rhythm alone.
 */
export async function ensureVisionLabels(
  d: AutoEditDeps,
  clip: { id: string; r2Key: string; durationS: number },
  path: () => Promise<string>,
  dir: string,
): Promise<VisionFrame[] | null> {
  const cached = await cachedVision(d.db, clip.id, clip.r2Key);
  if (cached) return cached.frames;
  if (!d.anthropicKey) return null;
  const runner = d.runner ?? ffmpegAutoEditRunner;
  const grab = runner.frames ?? ffmpegAutoEditRunner.frames!;
  const now = d.now?.() ?? new Date();
  const empty = (model: string, costCents: number): VisionLabels => ({ v: VISION_VERSION, key: clip.r2Key, model, costCents, frames: [], at: now.toISOString() });
  let images: VisionFrameImage[];
  try {
    const p = await path();
    images = await withFfmpeg("background", () => grab(p, clip.durationS, dir));
  } catch (err) {
    if (err instanceof FixError && err.code === "ffmpeg-missing") return null;
    // An unreadable file stays unreadable: remembered (no AI was asked), so the background never loops on it.
    (d.log ?? console.log)(`[auto-edit] vision frames skipped for ${clip.id.slice(0, 8)}: ${err instanceof FixError ? err.message : "error"}`);
    await storeVision(d.db, clip.id, empty("frames-unreadable", 0));
    return [];
  }
  const r = await labelVisionFrames(images, { apiKey: d.anthropicKey, db: d.db as never, now, client: d.aiClient, blocklist: d.blocklist, log: d.log });
  // No key, over the cap, or no answer at all: nothing cached, asked again later.
  if (!r.ok && r.reason !== "invalid") return null;
  // An answer (even an unusable one, which still cost tokens) is cached: the same file is never asked twice.
  const labels: VisionLabels = r.ok ? { ...empty(r.model, r.costCents), frames: r.frames } : empty("claude-haiku-5-5", r.costCents);
  await storeVision(d.db, clip.id, labels);
  return labels.frames;
}

/** After a failed background call, background labelling rests this long (edits still ask when they need labels). */
const VISION_PAUSE_MS = 30 * 60_000;
let visionPausedUntil = 0;

/**
 * Background labelling (F31): while a type's rules need windows and AI is set up, label up to `max` auto-pick pool
 * clips of that type that have no labels for their file yet. Returns how many were labelled.
 */
export async function labelPoolVisionOnce(d: AutoEditDeps, max = d.visionPerTick ?? 2): Promise<number> {
  if (!d.anthropicKey || !d.storage || max <= 0) return 0;
  const nowMs = (d.now?.() ?? new Date()).getTime();
  if (nowMs < visionPausedUntil) return 0;
  const types: StyleType[] = [];
  for (const t of STYLE_TYPES) if (rulesNeedWindows(await getEditorRules(d.db, t))) types.push(t);
  // F33: the templates name exercises and find poses from the labels, so while the daily top-up makes templates the
  // workout pool is labelled ahead of time (auto-pick then sees which sessions have 5 exercises).
  if (!types.includes("workout") && (await templatesWanted(d.db))) types.push("workout");
  if (!types.length) return 0;
  if (!(await (d.hasFfmpeg ?? (() => hasBinary("ffmpeg")))())) return 0;
  const pool = (await loadAutoEditPool(d.db, { onlyIds: d.onlyIds, template: types.includes("workout") ? "day-breakdown" : "montage" })).filter((c) => c.videoType && (types as string[]).includes(c.videoType));
  if (!pool.length) return 0;
  const { rows } = await d.db.query(
    `select m.id, m.r2_key, m.duration_s from media m
      where m.id = any($1::uuid[]) and coalesce(m.duration_s, 0) > 0
        and not exists (select 1 from media_analysis x where x.media_id = m.id and x.summary->'vision'->>'key' = m.r2_key and x.summary->'vision'->>'v' = $2)
      order by m.created_at desc limit $3`,
    [pool.map((c) => c.mediaId), String(VISION_VERSION), max],
  );
  let n = 0;
  for (const r of rows as Array<{ id: string; r2_key: string; duration_s: string | number }>) {
    const tmp = (d.tmpDir ?? (() => mkdtempSync(join(tmpdir(), "autopilot-vision-"))))();
    try {
      const local = join(tmp, `clip${extname(r.r2_key) || ".mp4"}`);
      const frames = await ensureVisionLabels(d, { id: String(r.id), r2Key: r.r2_key, durationS: Number(r.duration_s) }, async () => {
        await d.storage!.download(r.r2_key, local);
        return local;
      }, tmp);
      if (frames === null) {
        visionPausedUntil = nowMs + VISION_PAUSE_MS; // over the cap or no answer: rest, then try again
        break;
      }
      n++;
    } catch (err) {
      (d.log ?? console.log)(`[auto-edit] vision labels skipped for ${String(r.id).slice(0, 8)}: ${(err as Error)?.name ?? "error"}`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  return n;
}

/** F33: the daily top-up makes templates (auto_edit_min_queue > 0 and one of them on in auto_edit_daily). */
async function templatesWanted(db: Queryable): Promise<boolean> {
  if ((await getAutoEditMinQueue(db)) === 0) return false;
  const daily = await getAutoEditDaily(db);
  return daily.dayBreakdown || daily.gymEdit || daily.splitWeekly;
}

/**
 * F33: the real set count per exercise of each session (key = templateSessions key): the session's clips (the
 * sources, plus every other gym clip recorded within 3 h of them that isn't archived, an example or an edit, whatever
 * its lifecycle) with an exercise from their cached labels or their name.
 */
async function sessionSetCounts(db: Queryable, sessions: Array<{ key: string; clips: Array<{ mediaId: string; recordedAt: string }> }>): Promise<Record<string, Record<string, number>>> {
  const out: Record<string, Record<string, number>> = {};
  for (const s of sessions) {
    const times = s.clips.map((c) => Date.parse(c.recordedAt)).filter(Number.isFinite);
    if (!times.length) continue;
    const from = new Date(Math.min(...times) - 3 * 3_600_000).toISOString();
    const to = new Date(Math.max(...times) + 3 * 3_600_000).toISOString();
    const { rows } = await db.query(
      `select m.id, m.r2_key, m.source_path, m.folder,
              (select x.summary->'vision' from media_analysis x where x.media_id = m.id and x.summary ? 'vision' order by x.created_at desc limit 1) as vision
         from media m
        where coalesce(m.captured_at, m.created_at) between $1::timestamptz and $2::timestamptz
          and m.status <> 'archived' and m.example_for is null and coalesce(m.video_type, 'workout') = 'workout'
          and (m.role = 'raw' or m.video_type = 'workout')
          and not exists (select 1 from media_edits e where e.result_media_id = m.id)
        limit 400`,
      [from, to],
    );
    const counts: Record<string, number> = {};
    for (const r of rows as Array<{ id: string; r2_key: string; source_path: string | null; folder: string | null; vision: unknown }>) {
      const name = (r.source_path ?? "").split(/[\\/]/).pop() || null;
      const ex = clipExercise(asVisionLabels(r.vision, r.r2_key)?.frames ?? null, name, r.folder);
      if (ex) counts[ex.id] = (counts[ex.id] ?? 0) + 1;
    }
    out[s.key] = counts;
  }
  return out;
}

/** F33: a sound's drop, cached in sounds.beat_drop (measured once under the gate). null = none found or unreadable. */
async function soundDrop(d: AutoEditDeps, sound: { id: string; beat_drop?: unknown }, soundPath: string): Promise<number | null> {
  const cached = asSoundDrop(sound.beat_drop);
  if (cached) return cached.t;
  const runner = d.runner ?? ffmpegAutoEditRunner;
  const measure = runner.drop ?? ffmpegAutoEditRunner.drop!;
  try {
    const drop = await withFfmpeg("background", () => measure(soundPath));
    await d.db.query(`update sounds set beat_drop = $2::jsonb where id = $1`, [sound.id, JSON.stringify(drop)]);
    return drop.t;
  } catch (err) {
    if (err instanceof FixError && err.code === "ffmpeg-missing") throw err;
    (d.log ?? console.log)(`[auto-edit] drop not measured for sound ${String(sound.id).slice(0, 8)}: ${err instanceof FixError ? err.message : "error"}`);
    return null;
  }
}

/** Merges one key into the clip's newest analysis row (its other fields kept), else a new row. */
async function storeSummary(db: Queryable, mediaId: string, field: "silence" | "scenes" | "vision_segments", value: unknown, model: string): Promise<void> {
  const upd = await db.query(
    `update media_analysis set summary = coalesce(summary, '{}'::jsonb) || jsonb_build_object($3::text, $2::jsonb)
      where id = (select id from media_analysis where media_id = $1 order by created_at desc limit 1) returning id`,
    [mediaId, JSON.stringify(value), field],
  );
  if (!upd.rows.length) await db.query(`insert into media_analysis (media_id, summary, model) values ($1, jsonb_build_object($3::text, $2::jsonb), $4)`, [mediaId, JSON.stringify(value), field, model]);
}
async function cachedSummary(db: Queryable, mediaId: string, field: string): Promise<unknown> {
  const { rows } = await db.query(`select summary->$2 as v from media_analysis where media_id = $1 and summary ? $2 order by created_at desc limit 1`, [mediaId, field]);
  return rows[0]?.v;
}

/** F33: a kept take's silences, cached per file (media_analysis.summary.silence). */
async function takeSilences(d: AutoEditDeps, clip: { id: string; r2Key: string }, path: () => Promise<string>): Promise<SilenceMap> {
  const hit = asSilenceMap(await cachedSummary(d.db, clip.id, "silence"), clip.r2Key);
  if (hit) return hit;
  const runner = d.runner ?? ffmpegAutoEditRunner;
  const p = await path();
  const m = await withFfmpeg("background", () => (runner.silences ?? ffmpegAutoEditRunner.silences!)(p));
  const map: SilenceMap = { v: 1, key: clip.r2Key, durationS: m.durationS, silences: m.silences };
  await storeSummary(d.db, clip.id, "silence", map, "ffmpeg-silence");
  return map;
}

/** F33: a finished log's internal cuts, cached per file (media_analysis.summary.scenes). */
async function takeScenes(d: AutoEditDeps, clip: { id: string; r2Key: string }, path: () => Promise<string>): Promise<SceneMap> {
  const hit = asSceneMap(await cachedSummary(d.db, clip.id, "scenes"), clip.r2Key);
  if (hit) return hit;
  const runner = d.runner ?? ffmpegAutoEditRunner;
  const p = await path();
  const m = await withFfmpeg("background", () => (runner.scenes ?? ffmpegAutoEditRunner.scenes!)(p));
  const map: SceneMap = { v: 1, key: clip.r2Key, cuts: m.cuts };
  await storeSummary(d.db, clip.id, "scenes", map, "ffmpeg-scdet");
  return map;
}

/**
 * F33 overlay mode: a vision label per segment of a finished log (one frame at each segment's middle), cached per
 * file and cut list (media_analysis.summary.vision_segments). Without the key only what's cached; null = none.
 */
async function segmentLabels(d: AutoEditDeps, clip: { id: string; r2Key: string; durationS: number }, cuts: number[], path: () => Promise<string>, dir: string): Promise<VisionFrame[] | null> {
  const raw = await cachedSummary(d.db, clip.id, "vision_segments");
  const hit = asVisionLabels(raw, clip.r2Key);
  if (hit && JSON.stringify((raw as { cuts?: unknown }).cuts) === JSON.stringify(cuts)) return hit.frames;
  if (!d.anthropicKey) return null;
  const runner = d.runner ?? ffmpegAutoEditRunner;
  const times = segmentMidpoints(clip.durationS, cuts);
  let images: VisionFrameImage[];
  try {
    const p = await path();
    images = await withFfmpeg("background", () => (runner.frames ?? ffmpegAutoEditRunner.frames!)(p, clip.durationS, dir, times));
  } catch (err) {
    if (err instanceof FixError && err.code === "ffmpeg-missing") throw err;
    return null;
  }
  const now = d.now?.() ?? new Date();
  const r = await labelVisionFrames(images, { apiKey: d.anthropicKey, db: d.db as never, now, client: d.aiClient, blocklist: d.blocklist, log: d.log });
  if (!r.ok && r.reason !== "invalid") return null;
  const labels = { v: VISION_VERSION, key: clip.r2Key, model: r.ok ? r.model : "claude-haiku-5-5", costCents: r.costCents, frames: r.ok ? r.frames : [], at: now.toISOString(), cuts };
  await storeSummary(d.db, clip.id, "vision_segments", labels, labels.model);
  return labels.frames;
}

/** A hook line from a source's analysis (S2, when present) that passes the caption lint; else null. */
async function analysisHook(db: Queryable, ids: string[], blocklist: string[]): Promise<string | null> {
  const { rows } = await db.query(
    `select distinct on (media_id) summary->>'hook' as hook from media_analysis where media_id = any($1::uuid[]) and summary ? 'hook' order by media_id, created_at desc`,
    [ids],
  );
  for (const r of rows as Array<{ hook: string | null }>) {
    const h = (r.hook ?? "").replace(/\s+/g, " ").trim();
    if (!h || [...h].length > 60 || /[!\d]/.test(h)) continue;
    const lint = lintText({ text: h, kind: "hook", blocklist });
    if (!lint.issues.some((i) => i.severity === "error")) return h;
  }
  return null;
}

/** Hook texts of recent auto edits, newest first (so hookFor doesn't repeat them). */
async function recentHooks(db: Queryable): Promise<string[]> {
  const { rows } = await db.query(
    `select params->'texts'->0->>'text' as t from media_edits where kind = 'auto' and jsonb_typeof(params->'texts') = 'array' order by requested_at desc limit 20`,
  );
  return (rows as Array<{ t: string | null }>).map((r) => r.t ?? "").filter(Boolean);
}

/** How many recent edits (auto and Studio) the "Any sound" rotation looks back over. */
export const SOUND_ROTATION_LOOKBACK = 30;

/**
 * The bed for this edit: the style's (or template's) pinned sound, or (library + "Any sound") one of Sounds chosen by
 * pickSound: long enough for the edit, rotating away from the sounds recent edits used, leaning to the template's need
 * (2026-12-08; it used to be a blind seeded pick, so one song could repeat and a short one loop).
 */
/** A sound's cached drop as pickSound reads it: true/false once measured (t null = no clear drop), null = not yet. */
function dropOf(v: unknown): boolean | null {
  const d = asSoundDrop(v);
  return d ? d.t != null : null;
}

export async function resolveSound(
  db: Queryable,
  music: StyleMusic,
  seed: number,
  need: Pick<SoundPickInput, "needS" | "want"> = {},
): Promise<{ id: string; r2_key: string; duration_s: unknown; beats: unknown; beat_drop: unknown } | null> {
  if (music.mode !== "library") return null;
  if (music.soundId) {
    const { rows } = await db.query(`select id, r2_key, duration_s, beats, beat_drop from sounds where id = $1 and archived_at is null`, [music.soundId]);
    if (rows[0]) return rows[0];
  }
  const { rows } = await db.query(`select id, r2_key, duration_s, beats, beat_drop from sounds where archived_at is null order by created_at, id`);
  if (!rows.length) return null;
  const used = await db.query(`select sound_id from media_edits where sound_id is not null order by requested_at desc limit $1`, [SOUND_ROTATION_LOOKBACK]);
  const all = rows as Array<{ id: string; r2_key: string; duration_s: unknown; beats: unknown; beat_drop: unknown }>;
  const id = pickSound({
    sounds: all.map((r) => {
      const d = Number(r.duration_s);
      return { id: String(r.id), durationS: r.duration_s != null && Number.isFinite(d) && d > 0 ? d : null, hasDrop: dropOf(r.beat_drop), beats: asBeatGrid(r.beats)?.beats.length ?? null };
    }),
    recent: (used.rows as Array<{ sound_id: unknown }>).map((r) => String(r.sound_id)),
    ...need,
    seed,
  });
  return all.find((r) => String(r.id) === id) ?? null;
}

type TxDb = Queryable & { connect?: () => Promise<Queryable & { release(): void }>; release?: () => void };

/**
 * Runs `fn` in one transaction: on a pool, a checked-out client with begin/commit; on a client that's already
 * checked out (the db tests' outer transaction), a savepoint. Rolls back and rethrows on any error.
 */
export async function inTransaction<T>(db: Queryable, fn: (q: Queryable) => Promise<T>): Promise<T> {
  const d = db as TxDb;
  if (typeof d.release === "function" || typeof d.connect !== "function") {
    await db.query("savepoint auto_edit_tx");
    try {
      const r = await fn(db);
      await db.query("release savepoint auto_edit_tx");
      return r;
    } catch (err) {
      await db.query("rollback to savepoint auto_edit_tx").catch(() => {});
      throw err;
    }
  }
  const c = await d.connect();
  try {
    await c.query("begin");
    const r = await fn(c);
    await c.query("commit");
    return r;
  } catch (err) {
    await c.query("rollback").catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

/** Claims and makes one queued auto edit. */
export async function runAutoEditOnce(d: AutoEditDeps): Promise<AutoEditOutcome> {
  const only = d.onlyIds ?? null;
  await d.db.query(
    `update auto_edits set status = 'failed', finished_at = now(), error = 'The auto edit was interrupted. Tap Redo or make it again.'
      where status = 'running' and started_at < now() - interval '${STALE_RUNNING}' and ($1::uuid[] is null or id = any($1))`,
    [only],
  );
  const claimed = await d.db.query(
    `update auto_edits set status = 'running', started_at = now()
      where id = (select id from auto_edits where status = 'queued' and ($1::uuid[] is null or id = any($1))
                   order by requested_at for update skip locked limit 1)
      returning id, video_type, source_ids, style, seed, replaces, rules, template, template_options`,
    [only],
  );
  const job = claimed.rows[0] as Job | undefined;
  if (!job) return { kind: "idle" };
  if (!isEditTemplate(job.template)) job.template = "montage";
  const failed = async (reason: string): Promise<AutoEditOutcome> => {
    await fail(d.db, job.id, reason);
    return { kind: "failed", id: job.id, reason };
  };
  if (!d.storage) {
    await raiseMediaConfigAlert(d.db, AUTO_EDIT_STORAGE_ALERT, d.now?.());
    return failed(AUTO_EDIT_STORAGE_MISSING);
  }
  if (!(await (d.hasFfmpeg ?? (() => hasBinary("ffmpeg")))())) {
    await raiseMediaConfigAlert(d.db, AUTO_EDIT_FFMPEG_ALERT, d.now?.());
    return failed(FFMPEG_MISSING_MESSAGE);
  }
  try {
    return await makeEdit(d, job, failed);
  } catch (err) {
    const reason =
      err instanceof FixError || err instanceof AutoEditPlanError ? err.message : "The auto edit failed (storage or processing error). Nothing was posted.";
    if (err instanceof FixError && err.code === "ffmpeg-missing") await raiseMediaConfigAlert(d.db, AUTO_EDIT_FFMPEG_ALERT, d.now?.());
    if (!(err instanceof FixError) && !(err instanceof AutoEditPlanError)) (d.log ?? console.log)(`[auto-edit] failed ${job.id.slice(0, 8)}: ${(err as Error)?.name ?? "error"}`);
    return failed(reason);
  }
}

async function makeEdit(d: AutoEditDeps, job: Job, failed: (reason: string) => Promise<AutoEditOutcome>): Promise<AutoEditOutcome> {
  const log = d.log ?? ((l: string) => console.log(l));
  const runner = d.runner ?? ffmpegAutoEditRunner;
  const storage = d.storage!;
  const template: EditTemplate = job.template;
  const talking = template === "talking";
  // Talking requests carry a TalkingStyle (talking_style.<type>), the others an EditStyle.
  const style = styleOrDefault(talking ? "workout" : job.video_type, job.style);
  const talkStyle = talking ? talkingStyleOrDefault(job.style) : null;
  // Requests queued before 0022 carry no rules: none.
  const rules: EditorRules = rulesOrDefault(job.rules);
  const gym: GymTemplate | null = isGymTemplate(template) ? template : null;
  const options = gym ? templateOptionsOrDefault(gym, job.template_options) : null;
  const ids = [...new Set(job.source_ids.map(String))];
  const rows = (
    await d.db.query(
      `select id, r2_key, duration_s, source_path, coalesce(captured_at, created_at) as recorded_at, pillar, captured_at, folder, video_type, role
         from media m where id = any($1::uuid[]) and status <> 'archived' and coalesce(r2_key, '') <> '' and ${autoEditSourceSql("m", template)}`,
      [ids],
    )
  ).rows as Source[];
  const byId = new Map(rows.map((r) => [String(r.id), r]));
  const sources = ids.map((id) => byId.get(id)).filter((r): r is Source => !!r);
  if (!sources.length) return failed("These clips were used, archived or removed meanwhile, so there was nothing to edit.");

  const tmp = (d.tmpDir ?? (() => mkdtempSync(join(tmpdir(), "autopilot-autoedit-"))))();
  try {
    const local = new Map<string, string>();
    const fetchClip = async (s: Source) => {
      if (!local.has(s.id)) {
        const p = join(tmp, `src-${local.size}${extname(s.r2_key) || ".mp4"}`);
        await storage.download(s.r2_key, p);
        local.set(s.id, p);
      }
      return local.get(s.id)!;
    };

    // 1–2. Motion profiles (cached per clip; measured once under the gate). A talking take needs none.
    const clips = [];
    for (const s of talking ? [] : sources) {
      let prof = await cachedMotion(d.db, s.id);
      if (!prof) {
        const p = await fetchClip(s);
        prof = await withFfmpeg("background", () => runner.motion(p));
        await storeMotion(d.db, s.id, prof);
      }
      const dur = Number(s.duration_s);
      const durationS = Number.isFinite(dur) && dur > 0 ? dur : prof.durationS;
      // F31: vision labels when the rules need windows; F33: always for a template (exercises, poses). Cached per
      // file; without the key only what's cached.
      const wantVision = (gym || rulesNeedWindows(rules)) && !rules.avoidSourceIds.includes(s.id);
      const vision = wantVision ? await ensureVisionLabels(d, { id: s.id, r2Key: s.r2_key, durationS }, () => fetchClip(s), tmp) : null;
      clips.push({
        mediaId: s.id,
        durationS,
        motion: prof.motion,
        luma: prof.luma,
        fps: prof.fps,
        createdAt: new Date(s.recorded_at).toISOString(),
        name: (s.source_path ?? "").split(/[\\/]/).pop() || null,
        vision,
        folder: s.folder,
        videoType: s.video_type === "physique" ? ("physique" as const) : ("workout" as const),
      } satisfies TemplateClip);
    }

    // F33 overlay mode: a day breakdown of ONE finished log (a finished video, role 'final', > 30 s with internal
    // cuts) keeps the whole video. A raw take never gets overlay mode (or its 180 s).
    let overlay: { cuts: number[]; silences: SilenceMap; frames: VisionFrame[] | null } | null = null;
    if (gym === "day-breakdown" && clips.length === 1 && clips[0]!.durationS > 30 && sources[0]!.role === "final") {
      const s0 = sources[0]!;
      const sc = await takeScenes(d, { id: s0.id, r2Key: s0.r2_key }, () => fetchClip(s0));
      if (isOverlayCandidate(clips[0]!.durationS, sc.cuts)) {
        const sil = await takeSilences(d, { id: s0.id, r2Key: s0.r2_key }, () => fetchClip(s0));
        const frames = await segmentLabels(d, { id: s0.id, r2Key: s0.r2_key, durationS: clips[0]!.durationS }, sc.cuts, () => fetchClip(s0), tmp);
        overlay = { cuts: sc.cuts, silences: sil, frames };
      }
    }

    // The bed and its beats (cached on the sound). F33: a template's bed comes from its options (a talking take's
    // from its style; a finished log keeps its own sound); no beat sync.
    const music: StyleMusic = talkStyle
      ? talkStyle.bed.mode === "library"
        ? { mode: "library", soundId: talkStyle.bed.soundId, volume: 1 }
        : { mode: "none" }
      : overlay
        ? { mode: "none" }
        : options
          ? options.music
          : style.music;
    const sound = await resolveSound(d.db, music, job.seed, soundNeedFor(template, { beatSync: !gym && style.beatSync }));
    let soundPath: string | undefined;
    let beats: number[] | null = null;
    if (sound) {
      soundPath = join(tmp, `sound${extname(String(sound.r2_key)) || ".m4a"}`);
      await storage.download(String(sound.r2_key), soundPath);
      if (!gym && style.beatSync) {
        let grid = asBeatGrid(sound.beats);
        if (!grid) {
          const sd = Number(sound.duration_s);
          grid = await withFfmpeg("background", () => runner.beats(soundPath!, Number.isFinite(sd) && sd > 0 ? sd : null));
          await d.db.query(`update sounds set beats = $2::jsonb, bpm = $3 where id = $1`, [sound.id, JSON.stringify(grid), grid.bpm || null]);
        }
        beats = grid.beats.length >= 4 ? grid.beats : null;
      }
    }

    // 3. Plan (F33: a template's planner; the montage as before).
    let edl: Edl;
    let info: TemplateInfo | null = null;
    if (talking && talkStyle) {
      // F33 talking: the whole take (the first source; others go back to the pool), dead air trimmed, voice polished.
      const s0 = sources[0]!;
      const sil = talkStyle.trim ? await takeSilences(d, { id: s0.id, r2Key: s0.r2_key }, () => fetchClip(s0)) : null;
      const dur = Number(s0.duration_s);
      const durationS = Number.isFinite(dur) && dur > 0 ? dur : (sil?.durationS ?? 0);
      const hook = talkStyle.hookText ? await analysisHook(d.db, [s0.id], d.blocklist ?? []) : null;
      const plan = planTalking({ clip: { mediaId: s0.id, durationS }, silences: sil?.silences ?? [], style: talkStyle, soundId: sound ? String(sound.id) : null, hook, params: await getTemplateParams(d.db, "talking") });
      edl = plan.edl;
      info = plan.info;
    } else if (gym === "day-breakdown" && options && overlay) {
      const plan = planDayOverlay({
        clip: clips[0]!,
        cuts: overlay.cuts,
        silences: overlay.silences.silences,
        segmentFrames: overlay.frames,
        options,
        rules,
        seed: job.seed,
        split: await getGymSplit(d.db),
        timeZone: d.timeZone ?? (d.env ?? process.env).TZ_CREATOR,
        params: await getTemplateParams(d.db, "day-breakdown"),
      });
      const safe = plan.edl.texts.filter((t) => !lintText({ text: t.text.replace(/\n/g, " "), kind: "caption", blocklist: d.blocklist ?? [] }).issues.some((i) => i.rule.startsWith("privacy.")));
      edl = { ...plan.edl, texts: safe };
      info = plan.info;
    } else if (gym && options) {
      const drop = gym === "gym-edit" && sound && soundPath ? await soundDrop(d, sound, soundPath) : null;
      const timeZone = d.timeZone ?? (d.env ?? process.env).TZ_CREATOR;
      const sessions = gym === "gym-edit" ? [] : templateSessions(clips, { timeZone });
      const counts = sessions.length ? await sessionSetCounts(d.db, sessions.map((x) => ({ key: x.key, clips: x.clips.map((c) => ({ mediaId: c.mediaId, recordedAt: c.recordedAt })) }))) : {};
      const merged: Record<string, number> = {};
      for (const c of Object.values(counts)) for (const [k, n] of Object.entries(c)) merged[k] = (merged[k] ?? 0) + n;
      // A gym edit prefers clips no other live edit shows (a day breakdown made the same night uses its best sets).
      let pick = clips;
      if (gym === "gym-edit" && clips.length > 1) {
        const { rows: held } = await d.db.query(
          `select distinct unnest(a.source_ids)::text as id from auto_edits a left join media r on r.id = a.result_media_id
            where a.id <> $1 and a.source_ids && $2::uuid[] and a.status <> 'failed' and (r.id is null or r.lifecycle <> 'archived')`,
          [job.id, clips.map((c) => c.mediaId)],
        );
        const heldIds = new Set((held as Array<{ id: string }>).map((x) => x.id));
        const free = clips.filter((c) => !heldIds.has(c.mediaId));
        if (free.length && free.length < clips.length) pick = free;
      }
      // A day breakdown keeps off the sets a live gym edit shows (the top-up gives tonight's gym edit another set than
      // the one it expects the day to use, but the plan's pick among equally good sets is seeded, so only it can tell).
      let avoidClips: string[] = [];
      if (gym === "day-breakdown") {
        const { rows: shown } = await d.db.query(
          `select distinct unnest(a.source_ids)::text as id from auto_edits a left join media r on r.id = a.result_media_id
            where a.id <> $1 and a.template = 'gym-edit' and a.source_ids && $2::uuid[] and a.status <> 'failed' and (r.id is null or r.lifecycle <> 'archived')`,
          [job.id, clips.map((c) => c.mediaId)],
        );
        avoidClips = (shown as Array<{ id: string }>).map((x) => x.id);
      }
      const planInput = {
        options,
        avoidClips,
        params: await getTemplateParams(d.db, gym),
        soundId: sound ? String(sound.id) : null,
        rules,
        seed: job.seed,
        drop,
        split: await getGymSplit(d.db),
        timeZone,
        setCounts: merged,
        sessionSetCounts: counts,
      };
      let plan;
      try {
        plan = planTemplate(gym, { ...planInput, clips: pick });
      } catch (err) {
        if (pick === clips || !(err instanceof AutoEditPlanError)) throw err;
        plan = planTemplate(gym, { ...planInput, clips });
      }

      // The location boundary: every label is linted again (privacy rules); one that fails is left out.
      const safe = plan.edl.texts.filter((t) => !lintText({ text: t.text.replace(/\n/g, " "), kind: "caption", blocklist: d.blocklist ?? [] }).issues.some((i) => i.rule.startsWith("privacy.")));
      if (safe.length !== plan.edl.texts.length) log(`[auto-edit] ${plan.edl.texts.length - safe.length} label(s) left out of ${job.id.slice(0, 8)} by the privacy lint`);
      edl = { ...plan.edl, texts: safe };
      info = plan.info;
    } else {
      const hook = style.hookText.on ? ((await analysisHook(d.db, sources.map((s) => s.id), d.blocklist ?? [])) ?? hookFor(style.type, job.seed, await recentHooks(d.db))) : null;
      edl = planAutoEdit({ style, clips, beats, soundId: sound ? String(sound.id) : null, hook, seed: job.seed, rules });
    }
    const used = [...new Set(edl.clips.map((c) => c.mediaId))];
    // Clips the plan left out go back to the pool.
    await d.db.query(`update auto_edits set source_ids = $2::uuid[] where id = $1`, [job.id, used]);
    const first = byId.get(edl.clips[0]!.mediaId)!;

    // 4–5. Render: runEdl drops all metadata and refuses an output with a location tag.
    for (const id of used) await fetchClip(byId.get(id)!);
    const fonts = studioFonts(d.env ?? process.env);
    const out = join(tmp, "auto-edit.mp4");
    const r = await withFfmpeg("background", () =>
      runner.render(edl, { clipPaths: edl.clips.map((c) => local.get(c.mediaId)!), soundPath, fontPath: fonts.bold, plainFontPath: fonts.plain, outPath: out }, { timeoutMs: d.timeoutMs }),
    );

    // 6. QA, poster at the cover frame, fingerprint.
    const qa = await withFfmpeg("background", () => runner.qa(out));
    const hash = await sha256File(out);
    const key = `library/${hash}.mp4`;
    await storage.upload(key, out, "video/mp4");
    const durationS = qa.probe?.durationS ?? r.durationS;
    let posterKey: string | null = `posters/${hash}.jpg`;
    try {
      const jpg = join(tmp, "poster.jpg");
      await withFfmpeg("background", () => runner.poster(out, jpg, { durationS, coverS: edl.coverS }));
      await storage.upload(posterKey, jpg, "image/jpeg");
    } catch (err) {
      log(`[auto-edit] poster skipped for ${job.id.slice(0, 8)}: ${String((err as Error).message).split("\n")[0]}`);
      posterKey = null;
    }

    // 7–8. ONE transaction: the media row (finished, in Review, typed, derived from the first source), the
    // media_edits link (kind 'auto', the EDL: Studio opens it, the lifecycle marks the sources used once posted),
    // auto_edits 'done', and (Redo) the replaced video archived. A failure leaves no orphan Review video.
    const row = await inTransaction(d.db, async (q) => {
      const m = await insertMediaRow(q, {
        contentHash: hash,
        sourcePath: gym || talking ? `${job.video_type}-${template}-${job.id.slice(0, 8)}.mp4` : `${job.video_type}-auto-${job.id.slice(0, 8)}.mp4`,
        r2Key: key,
        durationS,
        width: qa.probe?.width ?? r.after.width,
        height: qa.probe?.height ?? r.after.height,
        pillar: first.pillar ?? (talking ? null : "gym"),
        qa,
        capturedAt: first.captured_at ? new Date(first.captured_at).toISOString() : null,
        posterKey,
        derivedFrom: first.id,
        folder: AUTO_EDIT_FOLDER,
        role: "final",
        videoType: job.video_type,
        lifecycle: "review",
      });
      // The same bytes again (an identical earlier edit that was discarded): back to Review.
      if (!m.inserted) await q.query(`update media set lifecycle = 'review', lifecycle_at = now(), updated_at = now() where id = $1 and lifecycle = 'archived'`, [m.id]);
      await d.onStep?.("media-row");
      await q.query(
        `insert into media_edits (kind, source_media_id, sound_id, params, status, result_media_id, requested_at, started_at, finished_at)
         values ('auto', $1, $2, $3::jsonb, 'done', $4, now(), now(), now())`,
        [first.id, edl.sound?.soundId ?? null, JSON.stringify(edl), m.id],
      );
      await d.onStep?.("media-edit");
      const done = await q.query(
        `update auto_edits set status = 'done', finished_at = now(), result_media_id = $2, error = null, template_info = $3::jsonb where id = $1 and status = 'running' returning id`,
        [job.id, m.id, info ? JSON.stringify(info) : null],
      );
      if (done.rows.length !== 1) throw new Error("auto edit no longer running");
      if (job.replaces) {
        // Redo: the video it replaces leaves Review (archived, never deleted) now that the new one is there.
        await q.query(
          `update media set lifecycle = 'archived', lifecycle_at = now(), updated_at = now()
            where id = (select result_media_id from auto_edits where id = $1) and id <> $2 and lifecycle = 'review'`,
          [job.replaces, m.id],
        );
      }
      return m;
    });
    // After the commit, under the gate (best effort; the backfill tick retries).
    if (row.inserted) await withFfmpeg("background", () => fingerprintNewMedia(d.db, row.id, out, durationS, { fingerprint: d.fingerprint, log, tag: "auto-edit" }));

    const ruleTag = [rules.requireReps ? "reps" : "", rules.avoidTransitions ? "no-walking" : ""].filter(Boolean).join("+");
    log(`[auto-edit] done ${job.id.slice(0, 8)} · ${gym ?? job.video_type} · ${used.length} clips · ${edl.clips.length} shots · ${r.durationS}s${beats ? " · beat-cut" : ""}${ruleTag ? ` · rules ${ruleTag}` : ""}`);
    return { kind: "done", id: job.id, mediaId: row.id, edl };
  } finally {
    rmSync(tmp, { recursive: true, force: true }); // the job's own temp dir only
  }
}

export type StyleLearnOutcome = { kind: "idle" } | { kind: "done"; type: StyleType; proposed: EditStyle } | { kind: "failed"; type: StyleType; reason: string };

/** One "Learn from examples" request: each example measured under the gate → summary → proposed style (+ AI line). */
export async function runStyleLearnOnce(d: AutoEditDeps): Promise<StyleLearnOutcome> {
  const claimed = await claimStyleLearn(d.db);
  if (!claimed) return { kind: "idle" };
  const { type, state } = claimed;
  const now = d.now?.() ?? new Date();
  const failWith = async (reason: string): Promise<StyleLearnOutcome> => {
    await finishStyleLearn(d.db, type, state, { status: "failed", error: reason }, now);
    return { kind: "failed", type, reason };
  };
  if (!d.storage) return failWith(AUTO_EDIT_STORAGE_MISSING);
  if (!(await (d.hasFfmpeg ?? (() => hasBinary("ffmpeg")))())) return failWith(FFMPEG_MISSING_MESSAGE);
  const runner = d.runner ?? ffmpegAutoEditRunner;
  const { rows } = await d.db.query(`select id, r2_key from media where id = any($1::uuid[]) and coalesce(r2_key, '') <> ''`, [state.exampleIds]);
  if (!rows.length) return failWith("The example videos aren't in the library any more. Upload them again.");
  const tmp = (d.tmpDir ?? (() => mkdtempSync(join(tmpdir(), "autopilot-stylelearn-"))))();
  try {
    const ms: ExampleMeasurement[] = [];
    for (const [i, r] of (rows as Array<{ id: string; r2_key: string }>).entries()) {
      const p = join(tmp, `example-${i}${extname(r.r2_key) || ".mp4"}`);
      await d.storage.download(r.r2_key, p);
      ms.push(await withFfmpeg("background", () => runner.example(p)));
    }
    const measured: StyleMeasurement = summarizeExamples(ms);
    const current = await getStyle(d.db, type);
    const proposed = proposeStyle(current, measured);
    const description = await describeLearnedStyle(measured, proposed, { apiKey: d.anthropicKey, db: d.db as never, now, client: d.aiClient, blocklist: d.blocklist, log: d.log });
    await finishStyleLearn(d.db, type, state, { status: "done", proposed, changes: styleDiff(current, proposed), measured, description, error: undefined }, now);
    (d.log ?? console.log)(`[auto-edit] learned a ${type} style from ${ms.length} example(s)`);
    return { kind: "done", type, proposed };
  } catch (err) {
    return failWith(err instanceof FixError ? err.message : "The examples couldn't be measured (storage or processing error).");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export type TemplateLearnOutcome = { kind: "idle" } | { kind: "done"; template: string; changes: number } | { kind: "failed"; template: string; reason: string };

/**
 * F33: one "learn a template from examples" request: each example (another creator's video, marked and archived)
 * measured under the gate (length, cuts → shot lengths, music vs voice), plus (only with ANTHROPIC_API_KEY) where its
 * text sits, read by Haiku from frames at the cuts; then bounded template parameters are proposed with a diff.
 */
export async function runTemplateLearnOnce(d: AutoEditDeps): Promise<TemplateLearnOutcome> {
  const claimed = await claimTemplateLearn(d.db);
  if (!claimed) return { kind: "idle" };
  const template = claimed.template;
  const now = d.now?.() ?? new Date();
  const failWith = async (reason: string): Promise<TemplateLearnOutcome> => {
    await finishTemplateLearn(d.db, claimed, { status: "failed", error: reason }, now);
    return { kind: "failed", template, reason };
  };
  if (!d.storage) return failWith(AUTO_EDIT_STORAGE_MISSING);
  if (!(await (d.hasFfmpeg ?? (() => hasBinary("ffmpeg")))())) return failWith(FFMPEG_MISSING_MESSAGE);
  const runner = d.runner ?? ffmpegAutoEditRunner;
  const { rows } = await d.db.query(`select id, r2_key from media where id = any($1::uuid[]) and coalesce(r2_key, '') <> '' and example_for is not null`, [claimed.exampleIds]);
  if (!rows.length) return failWith("The example videos aren't in the library any more. Upload them again.");
  const tmp = (d.tmpDir ?? (() => mkdtempSync(join(tmpdir(), "autopilot-templatelearn-"))))();
  try {
    const ms: ExampleMeasurement[] = [];
    const texts: Array<FrameTexts[] | null> = [];
    for (const [i, r] of (rows as Array<{ id: string; r2_key: string }>).entries()) {
      const p = join(tmp, `example-${i}${extname(r.r2_key) || ".mp4"}`);
      await d.storage.download(r.r2_key, p);
      const m = await withFfmpeg("background", () => runner.example(p));
      ms.push(m);
      let read: FrameTexts[] | null = null;
      if (d.anthropicKey && runner.frames) {
        try {
          const imgs = await withFfmpeg("background", () => runner.frames!(p, m.durationS, tmp, textFrameTimes(m)));
          const res = await readFrameTexts(imgs, { apiKey: d.anthropicKey, db: d.db as never, now, client: d.aiClient, log: d.log });
          read = res.ok ? res.frames : null;
        } catch (err) {
          if (err instanceof FixError && err.code === "ffmpeg-missing") throw err;
        }
      }
      texts.push(read);
    }
    const measured = templateMeasurement(ms, texts);
    const current = await getTemplateParams(d.db, template);
    const proposed = proposeTemplateParams(template, current, measured);
    const changes = templateParamsDiff(template, current, proposed);
    await finishTemplateLearn(d.db, claimed, { status: "done", proposed, changes, measured, error: undefined }, now);
    (d.log ?? console.log)(`[auto-edit] learned ${template} parameters from ${ms.length} example(s): ${changes.length} change(s)`);
    return { kind: "done", template, changes: changes.length };
  } catch (err) {
    return failWith(err instanceof FixError ? err.message : "The examples couldn't be measured (storage or processing error).");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** One tick: every queued edit (up to DRAIN_MAX), then one learn request, then a few pool clips' vision labels. */
export async function drainAutoEdits(d: AutoEditDeps): Promise<{ done: number; failed: number; learned: number; labelled: number }> {
  const s = { done: 0, failed: 0, learned: 0, labelled: 0 };
  for (let i = 0; i < DRAIN_MAX; i++) {
    const r = await runAutoEditOnce(d);
    if (r.kind === "idle") break;
    if (r.kind === "done") s.done++;
    else {
      s.failed++;
      (d.log ?? console.log)(`[auto-edit] failed ${r.id.slice(0, 8)}: ${r.reason}`);
    }
  }
  const l = await runStyleLearnOnce(d);
  if (l.kind !== "idle") s.learned++;
  const tl = await runTemplateLearnOnce(d);
  if (tl.kind !== "idle") s.learned++;
  // Only when nothing was waiting: an edit never waits behind background labelling.
  if (s.done + s.failed === 0) s.labelled = await labelPoolVisionOnce(d).catch(() => 0);
  return s;
}

// ---------- Daily top-up ----------

export interface AutoEditPlanResult {
  min: number;
  /** Edits waiting when the run looked (autoEditQueueCount: Review, editor-made Ready, being made). */
  have: number;
  queued: number;
  skipped: null | "off" | "enough" | "no-clips";
  /** F33: what was queued per template. */
  byTemplate?: Partial<Record<EditTemplate, number>>;
}

const SHORT: Record<EditTemplate, string> = { "day-breakdown": "day", "gym-edit": "gym", "split-breakdown": "split", montage: "montage", talking: "talking" };

export function formatAutoEditPlanLine(r: AutoEditPlanResult): string {
  const per = Object.entries(r.byTemplate ?? {})
    .filter(([, n]) => n)
    .map(([t, n]) => `${SHORT[t as EditTemplate]} ${n}`)
    .join(", ");
  return `[auto-edit-plan] min ${r.min} · have ${r.have} · queued ${r.queued}${per ? ` (${per})` : ""}${r.skipped ? ` · ${r.skipped}` : ""}`;
}

/** A non-failed request of this template asked for within the window (the top-up's once-a-day / once-a-week guard). */
async function madeWithin(db: Queryable, template: EditTemplate, hours: number, origin?: string): Promise<boolean> {
  const { rows } = await db.query(
    `select 1 from auto_edits where template = $1 and status <> 'failed' and requested_at > now() - make_interval(hours => $2::int) and ($3::text is null or origin = $3) limit 1`,
    [template, hours, origin ?? null],
  );
  return rows.length > 0;
}

/**
 * What the top-up counts as waiting: every video in Review, the Ready videos an editor made (media_edits), and edits
 * queued or being made. Finished videos that came in Ready by another road (uploads, the Instagram catch-up import)
 * don't count: they are a separate supply, and with auto drafts off they never reach the calendar on their own, so
 * counting them stopped the top-up for good (seen 2026-12-09: 150 Ready videos the editor never made, so no new edit for days).
 * `scope` (tests): only these media ids, and only edits with a source among them.
 */
export async function autoEditQueueCount(db: Queryable, scope?: readonly string[] | null): Promise<number> {
  const { rows } = await db.query(
    `select (select count(*) from media m
              where m.role = 'final' and m.status <> 'archived' and ($1::uuid[] is null or m.id = any($1::uuid[]))
                and (m.lifecycle = 'review' or (m.lifecycle = 'ready' and exists (select 1 from media_edits e where e.result_media_id = m.id))))::int
          + (select count(*) from auto_edits a where a.status in ('queued','running') and ($1::uuid[] is null or a.source_ids && $1::uuid[]))::int as have`,
    [scope ? [...scope] : null],
  );
  return Number(rows[0]?.have ?? 0);
}

/**
 * The daily top-up (03:30). While fewer edits wait than auto_edit_min_queue (autoEditQueueCount)
 * (0 = off), it queues what settings auto_edit_daily asks for (F33 defaults): 1 day breakdown and 1 gym edit a day when
 * there is footage (the gym edit avoids the day breakdown's best set per exercise), a split breakdown once a week, 1
 * talking edit a day when a yap/trading take waits; then, only with `montage` on, F27 montages up to the target.
 * Every auto-pick prefers the newest footage. Never schedules or approves anything.
 */
export async function runAutoEditPlanOnce(
  db: Queryable,
  opts: { timeZone?: string; log?: (l: string) => void; onlyIds?: string[]; now?: Date; /** Tests only: assume this waiting count. */ have?: number } = {},
): Promise<AutoEditPlanResult> {
  const min = await getAutoEditMinQueue(db);
  if (min === 0) return { min, have: 0, queued: 0, skipped: "off" };
  const have = opts.have ?? (await autoEditQueueCount(db));
  if (have >= min) return { min, have, queued: 0, skipped: "enough" };
  const daily = await getAutoEditDaily(db);
  const byTemplate: Partial<Record<EditTemplate, number>> = {};
  const taken = new Set<string>();
  const base = { timeZone: opts.timeZone, origin: "top-up" as const, onlyIds: opts.onlyIds, now: opts.now };
  const run = async (template: EditTemplate, extra: { limit?: number; exclude?: Set<string> } = {}) => {
    const q = await queueAutoPick(db, { ...base, template, ...extra });
    byTemplate[template] = (byTemplate[template] ?? 0) + q.queued.length;
    // The day breakdown's best set per exercise: tonight's gym edit shows another set.
    for (const x of q.queued) for (const id of x.likelyUsed ?? x.sourceIds) taken.add(id);
    return q.queued.length;
  };
  let queued = 0;
  if (daily.dayBreakdown && !(await madeWithin(db, "day-breakdown", 20, "top-up"))) queued += await run("day-breakdown");
  if (daily.gymEdit && !(await madeWithin(db, "gym-edit", 20, "top-up"))) queued += await run("gym-edit", { limit: 1, exclude: new Set(taken) });
  if (daily.splitWeekly && !(await madeWithin(db, "split-breakdown", 7 * 24))) queued += await run("split-breakdown");
  if (daily.talking && !(await madeWithin(db, "talking", 20, "top-up"))) queued += await run("talking", { limit: 1 });
  if (daily.montage && have + queued < min) queued += await run("montage", { limit: min - have - queued });
  return { min, have, queued, skipped: queued ? null : "no-clips", byTemplate };
}

/** The pg-boss surface these jobs use. */
export interface AutoEditBoss {
  createQueue(name: string): Promise<unknown>;
  work(name: string, options: { batchSize: number }, handler: (jobs: unknown) => Promise<unknown>): Promise<unknown>;
  schedule(name: string, cron: string, data?: object, options?: Record<string, unknown>): Promise<unknown>;
}

/** The minute tick (always) and the 03:30 top-up (only with TZ_CREATOR). */
export async function registerAutoEditJobs(boss: AutoEditBoss, depsIn: AutoEditDeps, timeZone: string | undefined): Promise<void> {
  const deps: AutoEditDeps = { ...depsIn, timeZone: depsIn.timeZone ?? timeZone };
  const log = deps.log ?? ((l: string) => console.log(l));
  await boss.createQueue(QUEUES.autoEdit);
  await boss.work(QUEUES.autoEdit, { batchSize: 1 }, async () => {
    await drainAutoEdits(deps);
  });
  // A render can take minutes: the job must not expire (and be retried) while ffmpeg is still running.
  await boss.schedule(QUEUES.autoEdit, "* * * * *", undefined, { singletonKey: "auto-edit-tick", expireInSeconds: 2 * 60 * 60, retryLimit: 0 });
  if (!timeZone) {
    log(AUTO_EDIT_PLAN_NO_TZ_LINE);
    return;
  }
  await boss.createQueue(QUEUES.autoEditPlan);
  await boss.work(QUEUES.autoEditPlan, { batchSize: 1 }, async () => {
    const r = await runAutoEditPlanOnce(deps.db, { timeZone, log });
    log(formatAutoEditPlanLine(r));
    return r;
  });
  await boss.schedule(QUEUES.autoEditPlan, AUTO_EDIT_PLAN_CRON, {}, { tz: timeZone, retryLimit: 0 });
}
