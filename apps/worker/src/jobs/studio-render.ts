// Studio render (F24, worker side). One queued media_edits row (kind = 'studio') per tick (concurrency 1): an EDL in
// params → runEdl (every distinct clip + the sound downloaded once) → QA → hash → upload library/<hash>.mp4 +
// posters/<hash>.jpg → a media row in folder "Studio" (derived_from = the first clip). NO batch item: the result shows
// up in Ready to post, where the creator approves it. Nothing here publishes.
// (The old "Make a reel" kind was removed in S1.5; queued rows of other kinds are left alone.)
// No delete statement in this file; the source clips and the sound are only read.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import {
  FFMPEG_MISSING_MESSAGE,
  FixError,
  hasBinary,
  insertMediaRow,
  makeCoverPoster,
  parseEdl,
  runQa,
  runEdl,
  sha256File,
  studioFonts,
  type Edl,
  type RunEdlInputs,
  type FixStats,
  type MediaStorage,
  type QaResult,
  withFfmpeg,
} from "@autopilot/media";
import { NOT_EXAMPLE_SQL } from "@autopilot/core";
import { QUEUES } from "../queue.js";
import { raiseMediaConfigAlert, type Queryable } from "./media-common.js";
import { fingerprintNewMedia, type Fingerprinter } from "./media-fingerprint.js";

export const STUDIO_STORAGE_MISSING = "Storage (R2) is not set up in the worker, so Studio exports can't be made";
export const STUDIO_STORAGE_ALERT = `Studio exports are paused: ${STUDIO_STORAGE_MISSING}. Set the R2_* env names.`;
export const STUDIO_FFMPEG_ALERT = `Studio exports are paused: ${FFMPEG_MISSING_MESSAGE}. Rebuild the worker image.`;
const STALE_RUNNING = "2 hours";

/** The Studio ffmpeg side, injectable so the job's DB behaviour is testable without ffmpeg. */
export interface StudioRunner {
  render(edl: Edl, inputs: RunEdlInputs, opts: { timeoutMs?: number }): Promise<{ outPath: string; durationS: number; after: FixStats }>;
  qa(path: string): Promise<QaResult>;
  poster(path: string, jpg: string, opts: { durationS: number; coverS: number | null }): Promise<void>;
}

export const ffmpegStudioRunner: StudioRunner = {
  render: (edl, inputs, opts) => runEdl(edl, inputs, opts),
  qa: (path) => runQa(path),
  poster: (path, jpg, opts) => makeCoverPoster(path, jpg, opts),
};

/** Library folder every Studio export lands in. */
export const STUDIO_FOLDER = "Studio";

/** "<first clip's file stem>-studio.mp4" (file name only, never the laptop folders). */
export function studioSourcePath(firstSourcePath: string | null): string {
  const name = (firstSourcePath ?? "").split(/[\\/]/).pop() ?? "";
  const stem = name ? basename(name, extname(name)) : "";
  return stem ? `${stem}-studio.mp4` : "studio.mp4";
}

export interface StudioRenderDeps {
  db: Queryable;
  storage: MediaStorage | null;
  studioRunner?: StudioRunner;
  /** Font lookup env (STUDIO_FONT_PATH / STUDIO_FONT_PLAIN_PATH); default process.env. */
  env?: Record<string, string | undefined>;
  hasFfmpeg?: () => Promise<boolean>;
  timeoutMs?: number;
  log?: (line: string) => void;
  tmpDir?: () => string;
  /** Tests only: claim only these edit ids. */
  onlyEditIds?: string[];
  now?: () => Date;
  /** F26 A: fingerprint of the rendered file (default ffmpeg; tests inject). */
  fingerprint?: Fingerprinter;
}

export type StudioRenderOutcome = { kind: "idle" } | { kind: "studio-done"; editId: string; mediaId: string } | { kind: "failed"; editId: string; reason: string };

const fail = async (db: Queryable, id: string, reason: string) => {
  await db.query(`update media_edits set status = 'failed', finished_at = now(), error = $2 where id = $1 and status = 'running'`, [id, reason]);
};

export async function runStudioRenderOnce(d: StudioRenderDeps): Promise<StudioRenderOutcome> {
  const log = d.log ?? ((l: string) => console.log(l));
  const only = d.onlyEditIds ?? null;
  await d.db.query(
    `update media_edits set status = 'failed', finished_at = now(), error = 'The Studio export was interrupted. Export it again.'
      where kind = 'studio' and status = 'running' and started_at < now() - interval '${STALE_RUNNING}' and ($1::uuid[] is null or id = any($1))`,
    [only],
  );
  const claimed = await d.db.query(
    `update media_edits set status = 'running', started_at = now()
      where id = (select id from media_edits where kind = 'studio' and status = 'queued' and ($1::uuid[] is null or id = any($1))
                   order by requested_at for update skip locked limit 1)
      returning id, params`,
    [only],
  );
  const job = claimed.rows[0] as { id: string; params: unknown } | undefined;
  if (!job) return { kind: "idle" };
  const failed = async (reason: string): Promise<StudioRenderOutcome> => {
    await fail(d.db, job.id, reason);
    return { kind: "failed", editId: job.id, reason };
  };

  if (!d.storage) {
    await raiseMediaConfigAlert(d.db, STUDIO_STORAGE_ALERT, d.now?.());
    return failed(STUDIO_STORAGE_MISSING);
  }
  if (!(await (d.hasFfmpeg ?? (() => hasBinary("ffmpeg")))())) {
    await raiseMediaConfigAlert(d.db, STUDIO_FFMPEG_ALERT, d.now?.());
    return failed(FFMPEG_MISSING_MESSAGE);
  }
  return runStudioJob(d, job, failed, log);
}

// F24 Studio render
type StudioMedia = { id: string; r2_key: string | null; pillar: string | null; source_path: string | null; captured_at: Date | string | null };

/**
 * The Studio branch: EDL from params (re-validated with the web's own parseEdl) → each distinct clip and the sound
 * downloaded once → runEdl → QA → hash → upload → poster at coverS → media row (folder "Studio", derived_from = the
 * first clip) → status 'done'. No batch item, no alert, nothing approved.
 */
async function runStudioJob(
  d: StudioRenderDeps,
  job: { id: string; params: unknown },
  failed: (reason: string) => Promise<StudioRenderOutcome>,
  log: (line: string) => void,
): Promise<StudioRenderOutcome> {
  const runner = d.studioRunner ?? ffmpegStudioRunner;
  const parsed = parseEdl(job.params);
  if (!parsed.ok) return failed(`The Studio edit couldn't be used: ${parsed.error}`);
  const edl = parsed.edl;
  const ids = [...new Set(edl.clips.map((c) => c.mediaId))];
  const rows = (
    // F33: never an archived clip or a style example (another creator's video): the render would be postable.
    await d.db.query(
      `select id, r2_key, pillar, source_path, captured_at from media m
        where id = any($1::uuid[]) and status <> 'archived' and lifecycle <> 'archived' and ${NOT_EXAMPLE_SQL("m")} and r2_key is not null`,
      [ids],
    )
  ).rows as StudioMedia[];
  const byId = new Map(rows.map((r) => [String(r.id), r]));
  if (ids.some((id) => !byId.get(id)?.r2_key)) return failed("A clip in this edit isn't in the library any more, so it can't be made.");
  let soundKey: string | null = null;
  if (edl.sound) {
    const s = (await d.db.query("select r2_key from sounds where id = $1", [edl.sound.soundId])).rows[0];
    if (!s?.r2_key) return failed("The sound for this edit is missing. Pick another one.");
    soundKey = String(s.r2_key);
  }
  const first = byId.get(edl.clips[0]!.mediaId)!;
  const storage = d.storage!;

  const tmp = (d.tmpDir ?? (() => mkdtempSync(join(tmpdir(), "autopilot-studio-"))))();
  try {
    const local = new Map<string, string>();
    for (const [k, id] of ids.entries()) {
      const p = join(tmp, `clip-${k}.mp4`);
      await storage.download(byId.get(id)!.r2_key!, p); // each distinct clip once
      local.set(id, p);
    }
    const sound = soundKey ? join(tmp, `sound${extname(soundKey) || ".m4a"}`) : undefined;
    if (soundKey && sound) await storage.download(soundKey, sound);
    const fonts = studioFonts(d.env ?? process.env);
    const out = join(tmp, "studio.mp4");
    // Shared ffmpeg gate (S1.4): a render waits for any upload being ingested, and never runs next to another heavy job.
    const r = await withFfmpeg("background", () =>
      runner.render(
        edl,
        { clipPaths: edl.clips.map((c) => local.get(c.mediaId)!), soundPath: sound, fontPath: fonts.bold, plainFontPath: fonts.plain, outPath: out },
        { timeoutMs: d.timeoutMs },
      ),
    );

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
      log(`[studio-render] studio poster skipped for edit ${job.id.slice(0, 8)}: ${String((err as Error).message).split("\n")[0]}`);
      posterKey = null;
    }
    const row = await insertMediaRow(d.db, {
      contentHash: hash,
      sourcePath: studioSourcePath(first.source_path),
      r2Key: key,
      durationS,
      width: qa.probe?.width ?? r.after.width,
      height: qa.probe?.height ?? r.after.height,
      pillar: first.pillar,
      qa,
      capturedAt: first.captured_at ? new Date(first.captured_at).toISOString() : null,
      posterKey,
      derivedFrom: first.id,
      folder: STUDIO_FOLDER,
    });
    // Fingerprinting is an ffmpeg pass too: under the shared gate.
    if (row.inserted) await withFfmpeg("background", () => fingerprintNewMedia(d.db, row.id, out, durationS, { fingerprint: d.fingerprint, log, tag: "studio-render" }));
    await d.db.query(`update media_edits set status = 'done', finished_at = now(), result_media_id = $2, error = null where id = $1 and status = 'running'`, [job.id, row.id]);
    log(`[studio-render] studio done ${job.id.slice(0, 8)} · ${edl.clips.length} clips · ${r.durationS}s`);
    return { kind: "studio-done", editId: job.id, mediaId: row.id };
  } catch (err) {
    const reason = err instanceof FixError ? err.message : "The Studio export failed (storage or processing error). Nothing was posted.";
    if (err instanceof FixError && err.code === "ffmpeg-missing") await raiseMediaConfigAlert(d.db, STUDIO_FFMPEG_ALERT, d.now?.());
    if (!(err instanceof FixError)) log(`[studio-render] studio failed ${job.id.slice(0, 8)}: ${(err as Error)?.name ?? "error"}`);
    return failed(reason);
  } finally {
    rmSync(tmp, { recursive: true, force: true }); // the job's own temp dir only
  }
}
// End of F24 Studio render.

/** The pg-boss surface this job uses. */
export interface ReelBoss {
  createQueue(name: string): Promise<unknown>;
  work(name: string, options: { batchSize: number }, handler: (jobs: unknown) => Promise<unknown>): Promise<unknown>;
  schedule(name: string, cron: string, data?: object, options?: Record<string, unknown>): Promise<unknown>;
}

/** Every minute, one export per tick, one worker at a time (batchSize 1 + skip locked). */
export async function registerStudioRenderJob(boss: ReelBoss, deps: StudioRenderDeps): Promise<void> {
  await boss.createQueue(QUEUES.studioRender);
  await boss.work(QUEUES.studioRender, { batchSize: 1 }, async () => {
    const r = await runStudioRenderOnce(deps);
    if (r.kind === "failed") console.log(`[studio-render] failed ${r.editId.slice(0, 8)}: ${r.reason}`);
  });
  // An export can take minutes: the job must not expire (and be retried) while ffmpeg is still running.
  // The singletonKey keeps its old value so the schedule row already stored in pg-boss stays the same one.
  await boss.schedule(QUEUES.studioRender, "* * * * *", undefined, { singletonKey: "media-reel-tick", expireInSeconds: 60 * 60, retryLimit: 0 });
}
