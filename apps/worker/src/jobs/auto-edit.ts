// Auto-edit (F27, docs/design/F27.md), the worker side. Three things, all on our own tables (nothing is published,
// scheduled or approved), so they run in dry-run too:
//  - `auto-edit` tick (every minute, one job at a time): drains queued auto_edits one after another. Per request:
//    sources → motion profiles (cached in media_analysis.summary.motion) → the sound's beats (cached on sounds) →
//    plan (packages/media autoedit.ts) → runEdl (metadata stripped, location re-checked) → QA → poster + fingerprint
//    → a media row (role 'final', lifecycle 'review', video_type, derived_from = the first source) + a media_edits
//    row (kind 'auto', params = the EDL) so Studio can open it and lifecycle sync marks the sources used once posted.
//    Then one "Learn from examples" request, if any. Every ffmpeg step runs under the shared ffmpeg gate.
//  - `auto-edit-plan` cron (03:30 creator-local): when Review + Ready hold fewer than auto_edit_min_queue videos
//    (settings, default 4, 0 = off), queues auto-pick requests up to that number. They land in Review.
//  - F31: every request carries the editor rules it was queued with (auto_edits.rules). With requireReps /
//    avoidTransitions and ANTHROPIC_API_KEY, each source gets vision labels first (6 frames at 360 px from the
//    already-stripped library file, under the ffmpeg gate; Haiku; cached in media_analysis.summary.vision per file,
//    so never asked twice), and the minute tick labels a few auto-pick pool clips in the background while a type's
//    rules need them. Without the key the planner uses the motion rhythm alone.
// No delete statement in this file; sources and sounds are only read.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import {
  analyzeSoundBeats,
  asBeatGrid,
  asMotionProfile,
  AUTO_EDIT_SOURCE_SQL,
  AutoEditPlanError,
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
  seededRandom,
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
} from "@autopilot/media";
import { describeLearnedStyle, labelVisionFrames, lintText, type StyleAiDeps } from "@autopilot/research";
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
  /** F31: six 360 px frames for the vision labels (default: grabVisionFrames). */
  frames?(path: string, durationS: number, dir: string): Promise<VisionFrameImage[]>;
}

export const ffmpegAutoEditRunner: AutoEditRunner = {
  motion: (p) => measureMotion(p),
  beats: (p, d) => analyzeSoundBeats(p, { durationS: d }),
  render: (edl, inputs, opts) => runEdl(edl, inputs, opts),
  qa: (p) => runQa(p),
  poster: (p, jpg, opts) => makeCoverPoster(p, jpg, opts),
  example: (p) => measureExample(p),
  frames: (p, d, dir) => grabVisionFrames(p, d, dir),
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
}

export type AutoEditOutcome =
  | { kind: "idle" }
  | { kind: "done"; id: string; mediaId: string; edl: Edl }
  | { kind: "failed"; id: string; reason: string };

type Source = { id: string; r2_key: string; duration_s: string | number | null; source_path: string | null; recorded_at: Date | string; pillar: string | null; captured_at: Date | string | null };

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
  if (!types.length) return 0;
  if (!(await (d.hasFfmpeg ?? (() => hasBinary("ffmpeg")))())) return 0;
  const pool = (await loadAutoEditPool(d.db, { onlyIds: d.onlyIds })).filter((c) => c.videoType && types.includes(c.videoType));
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

/** The bed for this edit: the style's sound, or (library + no sound chosen) one of Sounds picked by the seed. */
async function resolveSound(db: Queryable, style: EditStyle, seed: number): Promise<{ id: string; r2_key: string; duration_s: unknown; beats: unknown } | null> {
  if (style.music.mode !== "library") return null;
  if (style.music.soundId) {
    const { rows } = await db.query(`select id, r2_key, duration_s, beats from sounds where id = $1 and archived_at is null`, [style.music.soundId]);
    if (rows[0]) return rows[0];
  }
  const { rows } = await db.query(`select id, r2_key, duration_s, beats from sounds where archived_at is null order by created_at, id`);
  if (!rows.length) return null;
  return rows[Math.floor(seededRandom(seed ^ 0x5eed)() * rows.length)]!;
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
      returning id, video_type, source_ids, style, seed, replaces, rules`,
    [only],
  );
  const job = claimed.rows[0] as { id: string; video_type: StyleType; source_ids: string[]; style: unknown; seed: number; replaces: string | null; rules: unknown } | undefined;
  if (!job) return { kind: "idle" };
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

async function makeEdit(
  d: AutoEditDeps,
  job: { id: string; video_type: StyleType; source_ids: string[]; style: unknown; seed: number; replaces: string | null; rules: unknown },
  failed: (reason: string) => Promise<AutoEditOutcome>,
): Promise<AutoEditOutcome> {
  const log = d.log ?? ((l: string) => console.log(l));
  const runner = d.runner ?? ffmpegAutoEditRunner;
  const storage = d.storage!;
  const style = styleOrDefault(job.video_type, job.style);
  // Requests queued before 0022 carry no rules: none.
  const rules: EditorRules = rulesOrDefault(job.rules);
  const ids = [...new Set(job.source_ids.map(String))];
  const rows = (
    await d.db.query(
      `select id, r2_key, duration_s, source_path, coalesce(captured_at, created_at) as recorded_at, pillar, captured_at
         from media m where id = any($1::uuid[]) and status <> 'archived' and coalesce(r2_key, '') <> '' and ${AUTO_EDIT_SOURCE_SQL("m")}`,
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

    // 1–2. Motion profiles (cached per clip; measured once under the gate).
    const clips = [];
    for (const s of sources) {
      let prof = await cachedMotion(d.db, s.id);
      if (!prof) {
        const p = await fetchClip(s);
        prof = await withFfmpeg("background", () => runner.motion(p));
        await storeMotion(d.db, s.id, prof);
      }
      const dur = Number(s.duration_s);
      const durationS = Number.isFinite(dur) && dur > 0 ? dur : prof.durationS;
      // F31: vision labels when the rules need windows (cached per file; none without the key).
      const vision = rulesNeedWindows(rules) && !rules.avoidSourceIds.includes(s.id) ? await ensureVisionLabels(d, { id: s.id, r2Key: s.r2_key, durationS }, () => fetchClip(s), tmp) : null;
      clips.push({
        mediaId: s.id,
        durationS,
        motion: prof.motion,
        luma: prof.luma,
        fps: prof.fps,
        createdAt: new Date(s.recorded_at).toISOString(),
        name: (s.source_path ?? "").split(/[\\/]/).pop() || null,
        vision,
      });
    }

    // The bed and its beats (cached on the sound).
    const sound = await resolveSound(d.db, style, job.seed);
    let soundPath: string | undefined;
    let beats: number[] | null = null;
    if (sound) {
      soundPath = join(tmp, `sound${extname(String(sound.r2_key)) || ".m4a"}`);
      await storage.download(String(sound.r2_key), soundPath);
      if (style.beatSync) {
        let grid = asBeatGrid(sound.beats);
        if (!grid) {
          const sd = Number(sound.duration_s);
          grid = await withFfmpeg("background", () => runner.beats(soundPath!, Number.isFinite(sd) && sd > 0 ? sd : null));
          await d.db.query(`update sounds set beats = $2::jsonb, bpm = $3 where id = $1`, [sound.id, JSON.stringify(grid), grid.bpm || null]);
        }
        beats = grid.beats.length >= 4 ? grid.beats : null;
      }
    }

    // 3. Plan.
    const hook = style.hookText.on ? ((await analysisHook(d.db, sources.map((s) => s.id), d.blocklist ?? [])) ?? hookFor(style.type, job.seed, await recentHooks(d.db))) : null;
    const edl = planAutoEdit({ style, clips, beats, soundId: sound ? String(sound.id) : null, hook, seed: job.seed, rules });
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
        sourcePath: `${job.video_type}-auto-${job.id.slice(0, 8)}.mp4`,
        r2Key: key,
        durationS,
        width: qa.probe?.width ?? r.after.width,
        height: qa.probe?.height ?? r.after.height,
        pillar: first.pillar ?? "gym",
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
      const done = await q.query(`update auto_edits set status = 'done', finished_at = now(), result_media_id = $2, error = null where id = $1 and status = 'running' returning id`, [job.id, m.id]);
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
    log(`[auto-edit] done ${job.id.slice(0, 8)} · ${job.video_type} · ${used.length} clips · ${edl.clips.length} shots · ${r.durationS}s${beats ? " · beat-cut" : ""}${ruleTag ? ` · rules ${ruleTag}` : ""}`);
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
  // Only when nothing was waiting: an edit never waits behind background labelling.
  if (s.done + s.failed === 0) s.labelled = await labelPoolVisionOnce(d).catch(() => 0);
  return s;
}

// ---------- Daily top-up ----------

export interface AutoEditPlanResult {
  min: number;
  /** Review + Ready videos plus edits still being made, when the run looked. */
  have: number;
  queued: number;
  skipped: null | "off" | "enough" | "no-clips";
}

export function formatAutoEditPlanLine(r: AutoEditPlanResult): string {
  return `[auto-edit-plan] min ${r.min} · have ${r.have} · queued ${r.queued}${r.skipped ? ` · ${r.skipped}` : ""}`;
}

/** Tops Review + Ready up to auto_edit_min_queue with auto-pick requests. Never schedules or approves anything. */
export async function runAutoEditPlanOnce(db: Queryable, opts: { timeZone?: string; log?: (l: string) => void; onlyIds?: string[] } = {}): Promise<AutoEditPlanResult> {
  const min = await getAutoEditMinQueue(db);
  if (min === 0) return { min, have: 0, queued: 0, skipped: "off" };
  const { rows } = await db.query(
    `select (select count(*) from media m where m.role = 'final' and m.lifecycle in ('review','ready') and m.status <> 'archived')::int
          + (select count(*) from auto_edits where status in ('queued','running'))::int as have`,
  );
  const have = Number(rows[0]?.have ?? 0);
  if (have >= min) return { min, have, queued: 0, skipped: "enough" };
  const q = await queueAutoPick(db, { timeZone: opts.timeZone, limit: min - have, origin: "top-up", onlyIds: opts.onlyIds });
  return { min, have, queued: q.queued.length, skipped: q.queued.length ? null : "no-clips" };
}

/** The pg-boss surface these jobs use. */
export interface AutoEditBoss {
  createQueue(name: string): Promise<unknown>;
  work(name: string, options: { batchSize: number }, handler: (jobs: unknown) => Promise<unknown>): Promise<unknown>;
  schedule(name: string, cron: string, data?: object, options?: Record<string, unknown>): Promise<unknown>;
}

/** The minute tick (always) and the 03:30 top-up (only with TZ_CREATOR). */
export async function registerAutoEditJobs(boss: AutoEditBoss, deps: AutoEditDeps, timeZone: string | undefined): Promise<void> {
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
