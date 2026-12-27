// Browser upload → Library (F23, worker side). Every 'uploaded' row, one after another (a drain: on a pg notify from
// the web app, or the minute tick as the fallback; claimed with skip locked): download the raw file from the private
// incoming/<id>.<ext> key → ONE remux with ALL metadata dropped (the strip plan: -map_metadata -1 -map_chapters -1)
// → ONE ffprobe of the clean file = the facts + the single location/device-tag check → sha256 → upload
// library/<sha256>.mp4 while ONE ffmpeg makes the poster + fingerprint → media row (basename only as source_path, the
// folder NAME as folder; role / video type / topic copied from the upload; on conflict content_hash → 'duplicate')
// → delete the raw object → 'done'. QA (360p, 2 fps) runs afterwards in the background and never fails an upload.
// Nothing here publishes anything. The raw object is only ever deleted: after done/duplicate, on abort (cleanup),
// and 24 h after a failure. A file whose processing was cut short (restart, network, storage) goes back to 'uploaded'
// and is claimed again, twice at most; a file refused for what it is fails at once.
import { lstatSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { isLongTake } from "@autopilot/core";
import { storeFingerprint } from "@autopilot/db";
import {
  buildLongRawQa,
  checkRemuxDuration,
  FFMPEG_MISSING_MESSAGE,
  FIX_LIMITS,
  FixError,
  hasBinary,
  insertMediaRow,
  pendingQaResult,
  probeWithTags,
  QA_FAST,
  runLongRawQa,
  runQa,
  sha256File,
  stripRemux,
  withFfmpeg,
  isExampleFor,
  markAsExample,
  CLOUD_EDIT_FOLDER,
  CloudEditError,
  cloudEditForUpload,
  failCloudEdit,
  finishCloudEdit,
  isCloudUpload,
  isTransientStorageError,
  makeCoverPoster,
  type MediaStorage,
  type MultipartStorage,
  type ProbeResult,
  type QaResult,
  type TrueColors,
} from "@autopilot/media";
import { changeSettingRow, readSettingRow } from "@autopilot/media/src/settings-row.js";
import { listUploadAsk } from "@autopilot/media/src/upload-asks.js";
import { addDiary } from "@autopilot/media/src/upload-diary.js";
import pg from "pg";
import { QUEUES } from "../queue.js";
import { inTransaction, raiseMediaConfigAlert, type Queryable } from "./media-common.js";
import { posterAndFingerprintFile, type Fingerprinter } from "./media-fingerprint.js";

export const INGEST_STORAGE_MISSING = "Storage (R2) is not set up in the worker, so uploads can't be processed";
export const INGEST_STORAGE_ALERT = `Uploads are waiting: ${INGEST_STORAGE_MISSING}. Set the R2_* env names (docs/runbooks/uploads.md).`;
export const INGEST_FFMPEG_ALERT = `Uploads are waiting: ${FFMPEG_MISSING_MESSAGE}. Rebuild the worker image (docs/runbooks/uploads.md).`;
export const LOCATION_SURVIVED = "Location details survived the clean-up, so the clip was not kept. Export it again without location and re-upload.";
export const INGEST_FAILED = "Processing failed (storage error or a damaged file). Upload it again.";
export const INGEST_INTERRUPTED = "Processing was interrupted. Upload the file again.";
export const UPLOAD_NEVER_FINISHED = "The upload was never finished.";
/** The pg channel the web app notifies (`select pg_notify('media_ingest', <upload id>)`) once an upload completes. */
export const MEDIA_INGEST_CHANNEL = "media_ingest";
/** A 'processing' row not touched for this long lost its worker. A working one touches it every HEARTBEAT_MS, however long the file. */
const STALE_PROCESSING = "3 minutes"; // was 15: an edit cut short by a server update sat still that long (2026-12-27)
const HEARTBEAT_MS = 20_000;
/** A file whose processing was cut short is tried again this often, then it fails. */
export const MAX_RETRIES = 2;
/** After a storage or network error a file rests this long times its try, so a short outage doesn't use up both. */
const RETRY_WAIT_MS = 5 * 60_000;
/** settings: { "<upload id>": { n: tries used, after: not before } }, only for files on their way to another try. */
export const RETRIES_KEY = "media_ingest_retries";
const RETRIES_KEPT = 200;
/** Longest one tick may run before pg-boss calls it expired, and the longest one file keeps its heartbeat (a hung transfer must go stale). */
const MAX_JOB_S = 6 * 60 * 60;
/** Slow-server speed the time limits are worked out for. */
const SLOW_BYTES_PER_S = 30_000_000;
/** Temp space a file needs, times its size: the raw copy + the clean copy + some room for everything else on the disk. */
export const TEMP_SPACE_FACTOR = 2.2;
/** A failed upload's raw object is kept this long (to look into it), then deleted. Also: an unfinished upload is closed after it. */
const KEEP_FAILED = "24 hours";
const CLEANUP_BATCH = 20;

/** Remux time limit: the usual 15 min, more for a big file (copying reads and writes it, then +faststart does both again). */
export const remuxTimeoutMs = (bytes: number): number => Math.max(FIX_LIMITS.timeoutMs, Math.ceil((bytes * 4) / SLOW_BYTES_PER_S) * 1000);

/** "9 GB", "9.4 GB", "312 MB". */
const sizeLabel = (bytes: number) => (bytes >= 1024 ** 3 ? `${Number((bytes / 1024 ** 3).toFixed(1))} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`);
export const notEnoughSpace = (bytes: number): string => `Not enough free space on the server for this ${sizeLabel(bytes)} recording. Free up space there first, then upload it again.`;

/** Bytes free on the disk behind `dir`; null when it can't be told (the job then just tries). */
export async function freeBytesAt(dir: string): Promise<number | null> {
  try {
    const f = await statfs(dir);
    return f.bavail * f.bsize;
  } catch {
    return null;
  }
}

export type IngestStorage = MediaStorage & Pick<MultipartStorage, "abortMultipart" | "deleteObject">;

/** The ffmpeg side, injectable so the job's DB behaviour is testable without ffmpeg. */
export interface IngestRunner {
  /** ONE pass: writes `out` with all metadata stripped (never over `input`). Returns the camera's capture time from the raw file, if any (a date, not a place), its duration, and what was found out about a phone copy's colours. */
  strip(input: string, out: string, opts: { timeoutMs?: number }): Promise<{ capturedAt: string | null; durationS?: number; colors?: TrueColors | null }>;
  /** ONE ffprobe of the clean file: the facts plus the location-capable and device tag keys still in it (keys only). */
  probeClean(path: string): Promise<{ probe: ProbeResult; locationKeys: string[]; deviceKeys: string[] }>;
  /** ONE ffmpeg process: the poster JPEG (written to `jpg`) and the fingerprint. Never throws. */
  posterAndFingerprint(path: string, jpg: string, durationS: number): Promise<{ posterOk: boolean; fingerprint: string | null }>;
  /** The poster at a cloud edit's chosen cover frame (optional; the usual poster is kept when it fails). */
  coverPoster?(path: string, jpg: string, opts: { durationS: number; coverS: number | null }): Promise<void>;
  /** Background QA (360p / 2 fps). `probe` = the facts already stored, so no second ffprobe. */
  qa(path: string, probe?: ProbeResult): Promise<QaResult>;
  /** QA of a long raw recording: a few sound samples instead of a full decode (optional; without it only the file's facts are checked). */
  longRawQa?(path: string, probe: ProbeResult): Promise<QaResult>;
}

/** Strip = the touch-up engine's strip-only plan (stream copy) in ONE ffmpeg pass; if the codecs can't be copied into mp4, re-encode once. */
export async function stripUpload(input: string, out: string, opts: { timeoutMs?: number } = {}): ReturnType<typeof stripRemux> {
  return stripRemux(input, out, opts);
}

export const ffmpegIngestRunner: IngestRunner = {
  strip: stripUpload,
  probeClean: (path) => probeWithTags(path),
  posterAndFingerprint: (path, jpg, durationS) => posterAndFingerprintFile(path, jpg, durationS),
  coverPoster: (path, jpg, opts) => makeCoverPoster(path, jpg, opts),
  qa: (path, probe) => runQa(path, "reels", { fast: QA_FAST, probe }),
  longRawQa: runLongRawQa,
};

export interface MediaIngestDeps {
  db: Queryable;
  storage: IngestStorage | null;
  runner?: IngestRunner;
  hasFfmpeg?: () => Promise<boolean>;
  timeoutMs?: number;
  log?: (line: string) => void;
  tmpDir?: () => string;
  /** Tests only: touch only these upload ids (claim, stale and cleanup). */
  onlyUploadIds?: string[];
  /** Tests only: the background QA step looks at these media ids only. */
  onlyMediaIds?: string[];
  now?: () => Date;
  /** F26 A: fingerprint of the clean file (default: made together with the poster in one ffmpeg process; tests inject). */
  fingerprint?: Fingerprinter;
  /** Tests: free bytes on the temp disk, and how often a running file says it's alive. */
  freeBytes?: (dir: string) => Promise<number | null>;
  heartbeatMs?: number;
  /** A video came in with a note for Claude and is on its list now: an editing session may start (when that's set up). */
  startEditor?: () => Promise<unknown>;
}

export type MediaIngestOutcome =
  | { kind: "idle" }
  | { kind: "paused"; reason: string }
  | { kind: "done"; uploadId: string; mediaId: string }
  | { kind: "duplicate"; uploadId: string; mediaId: string }
  | { kind: "retry"; uploadId: string }
  | { kind: "failed"; uploadId: string; reason: string };

type Retries = Record<string, { n: number; after: string }>;
const asRetries = (v: unknown): Retries =>
  Object.fromEntries(
    Object.entries((v && typeof v === "object" ? v : {}) as Retries).filter(([id, r]) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) && Number.isInteger(r?.n) && typeof r.after === "string"),
  );

/** A 'processing' row back to 'uploaded' for another try; false = its tries are used up, or it isn't processing any more. */
async function giveBack(q: Queryable, id: string, now: Date, waitMs: number): Promise<boolean> {
  const live = new Set((await q.query(`select id from uploads where status in ('uploaded','processing')`)).rows.map((r) => String(r.id)));
  const n = await changeSettingRow(q, RETRIES_KEY, (cur) => {
    const all = asRetries(cur);
    const n = (all[id]?.n ?? 0) + 1;
    if (n > MAX_RETRIES) return null;
    const others = Object.entries(all).filter(([k]) => k !== id && live.has(k)); // cancelled ones go
    others.sort((a, b) => b[1].after.localeCompare(a[1].after)).splice(RETRIES_KEPT - 1);
    return { value: Object.fromEntries([...others, [id, { n, after: new Date(now.getTime() + n * waitMs).toISOString() }]]), out: n };
  });
  if (!n) return false;
  return (await q.query(`update uploads set status = 'uploaded', updated_at = now() where id = $1 and status = 'processing' returning id`, [id])).rows.length > 0;
}

/** The file is finished with, one way or the other: its tries are forgotten. */
const forgetRetries = (db: Queryable, id: string) =>
  changeSettingRow(db, RETRIES_KEY, (cur) => {
    const { [id]: mine, ...rest } = asRetries(cur);
    return mine ? { value: rest, out: true } : null;
  });

/** Storage, network, or the database going away under the job: nothing wrong with the file. */
const isTransient = (err: unknown): boolean => {
  const e = err as { code?: unknown; message?: unknown } | null | undefined;
  return isTransientStorageError(err) || /^(08|57P0)/.test(String(e?.code)) || /^Connection terminated/.test(String(e?.message));
};

const fail = async (db: Queryable, id: string, reason: string) => {
  await db.query(`update uploads set status = 'failed', error = $2, updated_at = now(), finished_at = now() where id = $1 and status = 'processing'`, [id, reason]);
  await failCloudEdit(db, id, reason);
  await forgetRetries(db, id);
};

/** Rows whose worker is gone (no heartbeat): another try, or 'failed' once those are used up. */
async function rescueStale(d: MediaIngestDeps, log: (l: string) => void): Promise<void> {
  const stale = `status = 'processing' and updated_at < now() - interval '${STALE_PROCESSING}'`;
  const { rows } = await d.db.query(`select id from uploads where ${stale} and ($1::uuid[] is null or id = any($1))`, [d.onlyUploadIds ?? null]);
  for (const { id } of rows as Array<{ id: string }>) {
    await inTransaction(d.db, async (q) => {
      // Looked at again under the row lock: another worker may have rescued it, or its own just said it's alive.
      if (!(await q.query(`select id from uploads where id = $1 and ${stale} for update skip locked`, [id])).rows[0]) return;
      const again = await giveBack(q, id, d.now?.() ?? new Date(), 0);
      if (!again) await fail(q, id, INGEST_INTERRUPTED);
      log(`[media-ingest] interrupted ${id.slice(0, 8)} · ${again ? "it's tried again" : "no tries left"}`);
    });
  }
}

/** The mkdtemp names of the worker's own jobs (this file, media-fingerprint, auto-edit, ig-catchup, and fingerprint.ts in packages/media). */
const TEMP_DIR = /^autopilot-(ingest|qa|fp|fpf|vision|autoedit|stylelearn|templatelearn|igc)-[A-Za-z0-9]{6}$/;

/**
 * At worker start: temp folders an earlier life of this container left behind (a killed job never reaches its own
 * clean-up; a restart keeps /tmp). Only real folders with those names, last changed before this process started.
 */
export function clearLeftoverTempDirs(o: { dir?: string; startedAtMs?: number; log?: (line: string) => void } = {}): number {
  const dir = o.dir ?? tmpdir();
  const before = o.startedAtMs ?? Date.now() - process.uptime() * 1000;
  let cleared = 0;
  try {
    for (const name of readdirSync(dir).filter((n) => TEMP_DIR.test(n))) {
      try {
        const st = lstatSync(join(dir, name)); // lstat: a link is not a folder, so it's never followed
        if (!st.isDirectory() || st.mtimeMs >= before) continue;
        rmSync(join(dir, name), { recursive: true, force: true });
        cleared++;
      } catch {
        // Not removable: the next start tries again.
      }
    }
  } catch {
    // No temp folder to read: nothing to clear.
  }
  if (cleared) (o.log ?? console.log)(`[media] cleared ${cleared} leftover temp folder(s)`);
  return cleared;
}

/**
 * Raw objects no longer needed: done/duplicate/aborted rows still holding one (any age), failed rows after 24 h.
 * Unfinished uploads untouched for 24 h are closed (aborted) first. Clearing s3_upload_id marks a row cleaned.
 */
export async function cleanupIncoming(d: Pick<MediaIngestDeps, "db" | "storage" | "log" | "onlyUploadIds">): Promise<{ closed: number; cleaned: number }> {
  const only = d.onlyUploadIds ?? null;
  const closed = await d.db.query(
    `update uploads set status = 'aborted', error = $2, updated_at = now(), finished_at = now()
      where status = 'uploading' and updated_at < now() - interval '${KEEP_FAILED}' and ($1::uuid[] is null or id = any($1))
      returning id`,
    [only, UPLOAD_NEVER_FINISHED],
  );
  if (!d.storage) return { closed: closed.rows.length, cleaned: 0 };
  const { rows } = await d.db.query(
    `select id, r2_key, s3_upload_id from uploads
      where s3_upload_id is not null and ($1::uuid[] is null or id = any($1))
        and (status in ('done','duplicate','aborted') or (status = 'failed' and coalesce(finished_at, updated_at) < now() - interval '${KEEP_FAILED}'))
      order by updated_at limit ${CLEANUP_BATCH}`,
    [only],
  );
  let cleaned = 0;
  for (const r of rows as Array<{ id: string; r2_key: string; s3_upload_id: string }>) {
    try {
      await d.storage.abortMultipart(r.r2_key, r.s3_upload_id); // parts of an unfinished upload (no-op once completed)
      await d.storage.deleteObject(r.r2_key);
      await d.db.query("update uploads set s3_upload_id = null where id = $1 and s3_upload_id = $2", [r.id, r.s3_upload_id]);
      cleaned++;
    } catch (err) {
      d.log?.(`[media-ingest] cleanup deferred for ${r.id.slice(0, 8)}: ${(err as Error)?.name ?? "error"}`);
    }
  }
  return { closed: closed.rows.length, cleaned };
}

/** "14s", "0.4s", "1.2s": whole seconds from 10 s up. */
const fmtS = (ms: number) => {
  const s = ms / 1000;
  return s >= 10 ? `${Math.round(s)}s` : `${Math.round(s * 10) / 10}s`;
};
const fmtMb = (bytes: number) => `${Math.max(1, Math.round(bytes / 1_000_000))} MB`;

export async function runMediaIngestOnce(d: MediaIngestDeps): Promise<MediaIngestOutcome> {
  const log = d.log ?? ((l: string) => console.log(l));
  const runner = d.runner ?? ffmpegIngestRunner;
  const only = d.onlyUploadIds ?? null;
  await rescueStale(d, log);
  await cleanupIncoming({ ...d, log });

  // Config first, without claiming: a missing R2/ffmpeg must not fail (and lose) a big upload.
  const waiting = (await d.db.query(`select 1 from uploads where status = 'uploaded' and ($1::uuid[] is null or id = any($1)) limit 1`, [only])).rows.length > 0;
  if (!waiting) return { kind: "idle" };
  if (!d.storage) {
    await raiseMediaConfigAlert(d.db, INGEST_STORAGE_ALERT, d.now?.());
    return { kind: "paused", reason: INGEST_STORAGE_MISSING };
  }
  if (!(await (d.hasFfmpeg ?? (() => hasBinary("ffmpeg")))())) {
    await raiseMediaConfigAlert(d.db, INGEST_FFMPEG_ALERT, d.now?.());
    return { kind: "paused", reason: FFMPEG_MISSING_MESSAGE };
  }

  const nowIso = (d.now?.() ?? new Date()).toISOString();
  const resting = Object.entries(asRetries(await readSettingRow(d.db, RETRIES_KEY))).flatMap(([id, r]) => (r.after > nowIso ? [id] : []));
  // Claude's finished edits first (isCloudUpload): one never waits behind a batch of the creator's own files.
  const claimed = await d.db.query(
    `update uploads set status = 'processing', updated_at = now()
      where id = (select u.id from uploads u where u.status = 'uploaded' and ($1::uuid[] is null or u.id = any($1)) and u.id <> all($2::uuid[])
                   order by exists (select 1 from auto_edits a where a.upload_id = u.id) desc, u.updated_at for update of u skip locked limit 1)
      returning id, original_name, size_bytes, folder, r2_key, role, video_type, topic, example_for`,
    [only, resting],
  );
  const job = claimed.rows[0] as
    | {
        id: string;
        original_name: string;
        size_bytes: string | number;
        folder: string | null;
        r2_key: string;
        role: "raw" | "final" | null;
        video_type: "yap" | "workout" | "physique" | "trading" | null;
        topic: string | null;
        /** F33: an uploaded style example (another creator's video). */
        example_for: string | null;
      }
    | undefined;
  if (!job) return { kind: "idle" };
  const tag = job.id.slice(0, 8);

  const t0 = Date.now();
  const times: Array<[string, number]> = [];
  let step = "download";
  let sizeBytes = 0;
  const timed = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    step = name;
    const t = Date.now();
    try {
      return await fn();
    } finally {
      times.push([name, Date.now() - t]);
    }
  };
  const summary = (head: string) => `[media-ingest] ${head} ${tag}${sizeBytes ? ` · ${fmtMb(sizeBytes)}` : ""}${times.map(([n, ms]) => ` · ${n} ${fmtS(ms)}`).join("")} · total ${fmtS(Date.now() - t0)}`;

  const tmp = (d.tmpDir ?? (() => mkdtempSync(join(tmpdir(), "autopilot-ingest-"))))();
  // Without this a file that takes over 2 h would be called interrupted, by this worker or another, while it's still being worked on.
  const alive = setInterval(() => {
    if (Date.now() - t0 > MAX_JOB_S * 1000) return clearInterval(alive);
    void d.db.query(`update uploads set updated_at = now() where id = $1 and status = 'processing'`, [job.id]).catch(() => {});
  }, d.heartbeatMs ?? HEARTBEAT_MS);
  try {
    const rawBytes = Number(job.size_bytes);
    const free = await (d.freeBytes ?? freeBytesAt)(tmp);
    if (free != null && free < rawBytes * TEMP_SPACE_FACTOR) {
      const reason = notEnoughSpace(rawBytes);
      await fail(d.db, job.id, reason);
      log(`[media-ingest] failed ${tag} · step space · ${fmtMb(rawBytes)} file, ${fmtMb(free)} free, ${fmtMb(rawBytes * TEMP_SPACE_FACTOR)} needed`);
      return { kind: "failed", uploadId: job.id, reason };
    }
    const input = join(tmp, "raw");
    const out = join(tmp, "clean.mp4");
    await d.storage.download(job.r2_key, input);
    const { capturedAt, durationS: rawDurationS, colors } = await timed("remux", () => withFfmpeg("ingest", () => runner.strip(input, out, { timeoutMs: d.timeoutMs ?? remuxTimeoutMs(rawBytes) })));
    rmSync(input, { force: true }); // the raw copy (may carry location) leaves disk as soon as the clean one exists
    if (colors) {
      const { label, ...found } = colors;
      const says = { ...found, label: label ? `${label.primaries}/${label.transfer}/${label.matrix}` : "as it says" };
      log(`[media-ingest] ${tag} · colours: ${says.label} (it said ${says.said}) · ${says.same ?? "?"} apart as filmed, ${says.converted ?? "?"} as ordinary, ${says.pictures} pictures`);
      await addDiary(d.db, [{ at: new Date().toISOString(), what: "colors", name: job.original_name.slice(0, 200), ...says }]).catch(() => {});
    }
    // The single post-strip check: one ffprobe gives the facts AND the location/device tag keys.
    const clean = await timed("probe", () => runner.probeClean(out));
    if (clean.locationKeys.length || clean.deviceKeys.length) {
      await fail(d.db, job.id, LOCATION_SURVIVED);
      log(summary("failed") + " · step probe · location check");
      return { kind: "failed", uploadId: job.id, reason: LOCATION_SURVIVED };
    }
    if (rawDurationS != null) checkRemuxDuration(rawDurationS, clean.probe.durationS);
    sizeBytes = statSync(out).size;
    const hash = await timed("hash", () => sha256File(out));

    const existing = (await d.db.query("select id, (lifecycle = 'archived' and r2_key is null) as removed from media where content_hash = $1", [hash])).rows[0] as { id: string; removed: boolean } | undefined;
    let mediaId: string;
    let inserted = false;
    // A video Claude made in a cloud session: it goes to Review with its edit, never to the unsorted clips.
    const cloud = await cloudEditForUpload(d.db, job.id);
    // Cut short right after its edit was filed: the video is in Review already, only this row still has to close.
    const filed = !cloud && existing && (await d.db.query("select 1 from auto_edits where upload_id = $1 and status = 'done' and result_media_id = $2", [job.id, existing.id])).rows.length > 0;
    if (!cloud && !filed && (await isCloudUpload(d.db, job.id))) throw new CloudEditError("The edit was closed before its video arrived. Hand it in again.");
    // Archived, its file taken out of storage, and now sent again: the same clip gets its file back.
    const back = existing?.removed ? String(existing.id) : null;
    if (back) {
      const key = `library/${hash}.mp4`;
      await timed("store", () => d.storage!.upload(key, out, "video/mp4"));
      await d.db.query(`update media set r2_key = $2, updated_at = now() where id = $1`, [back, key]);
    }
    if (existing && cloud) {
      mediaId = String(existing.id);
      await inTransaction(d.db, (q) => finishCloudEdit(q, cloud, mediaId, false));
    } else if (existing) {
      mediaId = String(existing.id); // a duplicate keeps the existing row exactly as it is (role / type / topic too)
      // F33: the same bytes uploaded as a style example ARE another creator's video: the existing row is marked too.
      if (job.example_for && isExampleFor(job.example_for)) {
        const m = await markAsExample(d.db, [mediaId], job.example_for);
        if (!m.ok) log(`[media-ingest] ${tag}: the duplicate couldn't be marked as a style example (${m.error}); mark it from the Library`);
      } else if (back) {
        // What he chose for it this time counts.
        await d.db.query(`update media set lifecycle = 'new', lifecycle_at = now(), role = $2, video_type = $3, topic = $4, folder = coalesce($5, folder), updated_at = now() where id = $1`, [
          back,
          job.role ?? "final",
          job.video_type ?? null,
          job.topic ?? null,
          job.folder,
        ]);
        inserted = true; // "Done", not "Duplicate"
      }
    } else {
      const key = `library/${hash}.mp4`;
      const jpg = join(tmp, "poster.jpg");
      const dur = clean.probe.durationS;
      // The video upload (network) and the poster + fingerprint ffmpeg (CPU) run side by side.
      const [up, pf] = await timed("poster+fp", () =>
        Promise.allSettled([
          d.storage!.upload(key, out, "video/mp4"),
          withFfmpeg("ingest", () => runner.posterAndFingerprint(out, jpg, dur)).catch(() => ({ posterOk: false, fingerprint: null as string | null })),
        ]),
      );
      if (up.status === "rejected") throw up.reason;
      const made = pf.status === "fulfilled" ? pf.value : { posterOk: false, fingerprint: null };
      let posterKey: string | null = `posters/${hash}.jpg`;
      try {
        if (cloud && runner.coverPoster) await withFfmpeg("ingest", () => runner.coverPoster!(out, jpg, { durationS: dur, coverS: cloud.edl.coverS }));
        else if (!made.posterOk) throw new Error("poster: ffmpeg wrote no frame");
        await d.storage.upload(posterKey, jpg, "image/jpeg");
      } catch (err) {
        log(`[media-ingest] poster skipped for ${tag}: ${String((err as Error)?.message ?? err).split("\n")[0]!.slice(0, 80)}`);
        posterKey = null;
      }
      step = "save";
      const values: Parameters<typeof insertMediaRow>[1] = {
        contentHash: hash,
        sourcePath: basename(job.original_name.replace(/\\/g, "/")),
        r2Key: key,
        durationS: dur,
        width: clean.probe.width,
        height: clean.probe.height,
        pillar: null,
        qa: pendingQaResult(clean.probe) as QaResult, // placeholder; the background QA step replaces it
        qaPending: true,
        capturedAt,
        posterKey,
        derivedFrom: null,
        folder: job.folder,
        role: job.example_for ? "final" : (job.role ?? "final"),
        videoType: job.video_type ?? null,
        topic: job.topic ?? null,
        // F33: a style example is created marked and archived in this same insert: never visible as an unsorted clip.
        ...(job.example_for ? { exampleFor: job.example_for, lifecycle: "archived" as const } : {}),
      };
      const row = cloud
        ? await inTransaction(d.db, async (q) => {
            const m = await insertMediaRow(q, {
              ...values,
              sourcePath: `claude-${cloud.template}-${cloud.id.slice(0, 8)}.mp4`,
              folder: CLOUD_EDIT_FOLDER,
              pillar: cloud.first.pillar as never,
              capturedAt: cloud.first.capturedAt,
              derivedFrom: cloud.first.id,
              role: "final",
              videoType: cloud.videoType,
              lifecycle: "review",
            });
            await finishCloudEdit(q, cloud, m.id, m.inserted);
            return m;
          })
        : await insertMediaRow(d.db, values);
      mediaId = row.id;
      inserted = row.inserted;
      if (inserted) {
        // Best effort: a missing fingerprint leaves fingerprint_at null, so the backfill tick tries again from R2.
        try {
          const fp = d.fingerprint ? await d.fingerprint(out, dur) : made.fingerprint;
          if (fp) await storeFingerprint(d.db, mediaId, fp);
        } catch (err) {
          log(`[media-ingest] fingerprint skipped for ${tag}: ${(err as Error)?.name ?? "error"} (the backfill tick retries)`);
        }
      }
    }
    const status = inserted ? "done" : "duplicate";
    step = "finish";
    await d.db.query(`update uploads set status = $2, media_id = $3, error = null, updated_at = now(), finished_at = now() where id = $1 and status = 'processing'`, [
      job.id,
      status,
      mediaId,
    ]);
    await forgetRetries(d.db, job.id).catch(() => {}); // else the next retry drops it from the list
    if (!cloud) {
      // What he wants made of it, said while it was still going up. Without it the video is footage like any other.
      try {
        const asked = await listUploadAsk(d.db, job.id, mediaId, d.now?.());
        if (asked) log(`[media-ingest] ${tag} · ${asked.ok ? "on Claude's list" : `not on Claude's list: ${asked.error}`}`);
        if (asked?.ok) await d.startEditor?.();
      } catch (err) {
        log(`[media-ingest] ${tag} · its note for Claude couldn't be passed on: ${(err as Error)?.name ?? "error"}`);
      }
    }
    // The raw object is no longer needed; if storage refuses now, the next tick's cleanup retries.
    await cleanupIncoming({ db: d.db, storage: d.storage, log, onlyUploadIds: [job.id] });
    log(summary(status));
    // A long recording is checked now, while the clean copy is still here: fetching it again would cost as much as the ingest.
    if (inserted && !cloud && runner.longRawQa && isLongTake(clean.probe.durationS)) {
      try {
        const qa = await withFfmpeg("ingest", () => runner.longRawQa!(out, clean.probe));
        await d.db.query("update media set qa = $2::jsonb, qa_checked_at = now(), updated_at = now() where id = $1", [mediaId, JSON.stringify(qa)]);
      } catch (err) {
        log(`[media-ingest] qa skipped for ${tag}: ${(err as Error)?.name ?? "error"} (the background step checks the file's facts)`);
      }
    }
    return inserted ? { kind: "done", uploadId: job.id, mediaId } : { kind: "duplicate", uploadId: job.id, mediaId };
  } catch (err) {
    // Not the file's fault: the raw object is still there, so it goes back in the queue.
    if (isTransient(err) && (await inTransaction(d.db, (q) => giveBack(q, job.id, d.now?.() ?? new Date(), RETRY_WAIT_MS)))) {
      log(summary("interrupted") + ` · step ${step} · ${(err as Error)?.name ?? "error"} · it's tried again`);
      return { kind: "retry", uploadId: job.id };
    }
    // Plain words only; never echo paths, keys or upstream bodies. The raw object stays 24 h, then cleanup deletes it.
    const reason = err instanceof CloudEditError ? err.message : err instanceof FixError ? (err.code === "unsafe" && /Location/.test(err.message) ? LOCATION_SURVIVED : err.message) : INGEST_FAILED;
    if (err instanceof FixError && err.code === "ffmpeg-missing") await raiseMediaConfigAlert(d.db, INGEST_FFMPEG_ALERT, d.now?.());
    if (!(err instanceof FixError) && !(err instanceof CloudEditError)) log(`[media-ingest] failed ${tag}: ${(err as Error)?.name ?? "error"}`);
    await fail(d.db, job.id, reason);
    log(summary("failed") + ` · step ${step} · ${reason}`);
    return { kind: "failed", uploadId: job.id, reason };
  } finally {
    clearInterval(alive);
    rmSync(tmp, { recursive: true, force: true }); // the job's own temp dir only
  }
}

// ---- Background QA ------------------------------------------------------------------------------------------------

export type MediaQaOutcome = { kind: "idle" } | { kind: "paused" } | { kind: "checked"; mediaId: string } | { kind: "failed"; mediaId: string };

/**
 * One clip whose QA is still the upload's placeholder (qa_checked_at null + qa.pending): download it, run QA at
 * 360p / 2 fps at background priority, store media.qa / qa_checked_at. Long raw recordings only get their facts checked. A failure never touches the upload: the
 * placeholder is dropped to a legacy-shaped row (no version) and not retried (QA is advisory; Touch-up and its
 * re-check job were removed in S1.5).
 */
export async function runMediaQaOnce(d: Pick<MediaIngestDeps, "db" | "storage" | "runner" | "hasFfmpeg" | "log" | "tmpDir" | "onlyMediaIds">): Promise<MediaQaOutcome> {
  const log = d.log ?? ((l: string) => console.log(l));
  const runner = d.runner ?? ffmpegIngestRunner;
  if (!d.storage) return { kind: "paused" };
  const { rows } = await d.db.query(
    `select id, r2_key, qa, duration_s from media
      where qa_checked_at is null and qa->>'pending' = 'true' and r2_key like 'library/%'
        and ($1::uuid[] is null or id = any($1))
      order by created_at limit 1`,
    [d.onlyMediaIds ?? null],
  );
  const row = rows[0] as { id: string; r2_key: string; qa: QaResult; duration_s: string | null } | undefined;
  if (!row) return { kind: "idle" };
  // A long recording is never fetched and decoded again: ingest samples it; if that didn't happen, the file's facts do.
  if (isLongTake(Number(row.duration_s)) && row.qa?.probe) {
    await d.db.query("update media set qa = $2::jsonb, qa_checked_at = now(), updated_at = now() where id = $1", [row.id, JSON.stringify(buildLongRawQa(row.qa.probe, undefined))]);
    return { kind: "checked", mediaId: String(row.id) };
  }
  if (!(await (d.hasFfmpeg ?? (() => hasBinary("ffmpeg")))())) return { kind: "paused" };
  const tag = String(row.id).slice(0, 8);
  const t0 = Date.now();
  const tmp = (d.tmpDir ?? (() => mkdtempSync(join(tmpdir(), "autopilot-qa-"))))();
  try {
    const file = join(tmp, "clip.mp4");
    await d.storage.download(row.r2_key, file);
    const qa = await withFfmpeg("background", () => runner.qa(file, row.qa?.probe));
    await d.db.query("update media set qa = $2::jsonb, qa_checked_at = now(), updated_at = now() where id = $1", [row.id, JSON.stringify(qa)]);
    log(`[media-ingest] qa ${tag} · ${fmtS(Date.now() - t0)}`);
    return { kind: "checked", mediaId: String(row.id) };
  } catch (err) {
    log(`[media-ingest] qa skipped for ${tag}: ${(err as Error)?.name ?? "error"}`);
    try {
      await d.db.query("update media set qa = qa - 'pending' - 'version', qa_checked_at = now(), updated_at = now() where id = $1", [row.id]);
    } catch {
      // The row stays pending; the next pass tries again.
    }
    return { kind: "failed", mediaId: String(row.id) };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ---- Drain, notify, tick ------------------------------------------------------------------------------------------

export interface DrainSummary {
  processed: number;
  done: number;
  duplicate: number;
  /** Cut short by storage or the network, waiting for another try. */
  retried: number;
  failed: number;
  qaChecked: number;
  paused: string | null;
}

/**
 * Claim and process every 'uploaded' row, one after another, until none are left; then the background QA for
 * clips still waiting for it (checking for new uploads again between each QA, so ingest always goes first).
 */
export async function drainMediaIngest(d: MediaIngestDeps): Promise<DrainSummary> {
  const s: DrainSummary = { processed: 0, done: 0, duplicate: 0, retried: 0, failed: 0, qaChecked: 0, paused: null };
  for (;;) {
    const r = await runMediaIngestOnce(d);
    if (r.kind === "paused") {
      s.paused = r.reason;
      return s;
    }
    if (r.kind !== "idle") {
      s.processed++;
      if (r.kind === "done") s.done++;
      else if (r.kind === "duplicate") s.duplicate++;
      else if (r.kind === "retry") s.retried++;
      else s.failed++;
      continue;
    }
    const q = await runMediaQaOnce(d);
    if (q.kind === "checked") s.qaChecked++;
    if (q.kind === "checked" || q.kind === "failed") continue;
    return s;
  }
}

export interface MediaIngestDrainer {
  /** Start a drain, or (when one is running) ask it to run again once it finishes. Resolves when the drain it joined is over. */
  trigger(): Promise<void>;
  busy(): boolean;
}

/** One drain loop at a time per process; a trigger during a drain sets a "run again" flag instead of starting a second loop. */
export function createMediaIngestDrainer(drain: () => Promise<unknown>, onError?: (err: unknown) => void): MediaIngestDrainer {
  let running: Promise<void> | null = null;
  let again = false;
  const loop = async () => {
    for (;;) {
      again = false;
      try {
        await drain();
      } catch (err) {
        onError?.(err);
      }
      if (!again) {
        running = null; // same tick as the check, so no trigger can slip in between
        return;
      }
    }
  };
  return {
    trigger() {
      if (running) {
        again = true;
        return running;
      }
      running = loop();
      return running;
    },
    busy: () => running !== null,
  };
}

/** The slice of pg.Client the listener uses (injectable for tests). */
export interface ListenClient {
  connect(): Promise<unknown>;
  query(sql: string): Promise<unknown>;
  on(event: "notification" | "error" | "end", cb: (...a: any[]) => void): unknown;
  removeAllListeners(): unknown;
  end(): Promise<unknown>;
}

/**
 * LISTEN on `media_ingest` with its own client (never a pooled one). Any notification (and every successful
 * (re)connect, to catch what was missed) calls `onNotify`. If the connection drops it reconnects with bounded
 * backoff (1 s doubling to 30 s); the minute tick stays as the fallback either way.
 */
export function startMediaIngestListener(o: {
  connectionString?: string;
  makeClient?: () => ListenClient;
  onNotify: () => void;
  log?: (line: string) => void;
  minBackoffMs?: number;
  maxBackoffMs?: number;
}): { stop(): Promise<void> } {
  const log = o.log ?? ((l: string) => console.log(l));
  const min = o.minBackoffMs ?? 1000;
  const max = o.maxBackoffMs ?? 30_000;
  const make = o.makeClient ?? (() => new pg.Client({ connectionString: o.connectionString }) as unknown as ListenClient);
  let stopped = false;
  let client: ListenClient | null = null;
  let backoff = min;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const scheduleReconnect = () => {
    if (stopped || timer) return;
    const wait = backoff;
    backoff = Math.min(max, backoff * 2);
    timer = setTimeout(() => {
      timer = null;
      void connect();
    }, wait);
  };

  const connect = async () => {
    if (stopped) return;
    const c = make();
    client = c;
    let lost = false;
    const drop = () => {
      if (lost) return;
      lost = true;
      if (client === c) client = null;
      try {
        c.removeAllListeners();
        c.on("error", () => {}); // a late error from a dead client must not crash the worker
      } catch {
        // ignore
      }
      void Promise.resolve(c.end()).catch(() => {});
      scheduleReconnect();
    };
    c.on("error", (err: unknown) => {
      log(`[media-ingest] listener error: ${(err as Error)?.name ?? "error"}`);
      drop();
    });
    c.on("end", drop);
    c.on("notification", (msg: { channel?: string }) => {
      if (!msg?.channel || msg.channel === MEDIA_INGEST_CHANNEL) o.onNotify();
    });
    try {
      await c.connect();
      await c.query(`listen ${MEDIA_INGEST_CHANNEL}`);
      backoff = min;
      o.onNotify(); // catch up on anything uploaded while we were not listening
    } catch (err) {
      log(`[media-ingest] listener connect failed: ${(err as Error)?.name ?? "error"} (retrying)`);
      drop();
    }
  };

  void connect();
  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      const c = client;
      client = null;
      if (c) {
        try {
          c.removeAllListeners();
          c.on("error", () => {});
          await c.end();
        } catch {
          // ignore
        }
      }
    },
  };
}

export interface MediaIngestRegisterDeps extends MediaIngestDeps {
  /** Postgres URL for the dedicated LISTEN connection; absent = no listener (the minute tick still works). */
  connectionString?: string;
}

/** The pg-boss surface this job uses. */
export interface MediaIngestBoss {
  createQueue(name: string): Promise<unknown>;
  work(name: string, options: { batchSize: number }, handler: (jobs: unknown) => Promise<unknown>): Promise<unknown>;
  schedule(name: string, cron: string, data?: object, options?: Record<string, unknown>): Promise<unknown>;
}

/** Every minute (the fallback) and on every notify: one drain at a time per process (skip locked keeps two workers apart). */
export async function registerMediaIngestJob(boss: MediaIngestBoss, deps: MediaIngestRegisterDeps): Promise<void> {
  const { connectionString, ...ingest } = deps;
  const log = ingest.log ?? ((l: string) => console.log(l));
  const drainer = createMediaIngestDrainer(
    () => drainMediaIngest(ingest),
    (err) => log(`[media-ingest] drain error: ${(err as Error)?.name ?? "error"}`),
  );
  if (connectionString) startMediaIngestListener({ connectionString, onNotify: () => void drainer.trigger(), log });
  await boss.createQueue(QUEUES.mediaIngest);
  await boss.work(QUEUES.mediaIngest, { batchSize: 1 }, async () => {
    // A drain already running (started by a notify) picks up whatever this tick would: ask it to loop once more and return.
    if (drainer.busy()) {
      void drainer.trigger();
      return;
    }
    await drainer.trigger();
  });
  // One 12 GB file can take an hour on a slow disk, and a tick drains every waiting file: it must not expire meanwhile.
  // Other ticks still run, so a crashed one blocks nothing.
  await boss.schedule(QUEUES.mediaIngest, "* * * * *", undefined, { singletonKey: "media-ingest-tick", expireInSeconds: MAX_JOB_S, retryLimit: 0 });
}
