// F26 A: video fingerprints (duplicate guard v2). Every job that creates a media row (media-ingest, media-fix,
// media-reel, Studio) fingerprints the clean file it just made (fingerprintNewMedia, best effort), and this backfill
// tick fills the rest (rows from before 0018, the laptop's editor renders, anything that failed): at most 20 clips per
// tick, one ffmpeg at a time, every 5 minutes, from the clean file in R2. Only media.fingerprint and
// media.fingerprint_at change; fingerprint_at is stamped when a file gives no fingerprint too, so an unreadable file is
// tried once. A failed download (or database write) is not the file's fault: no stamp, tried again later and later.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fingerprintFromFrames } from "@autopilot/core";
import { storeFingerprint } from "@autopilot/db";
import { grabPosterAndFingerprintFrames, hasBinary, withFfmpeg } from "@autopilot/media";
import type PgBoss from "pg-boss";
import type { MediaStorage, Queryable } from "./media-common.js";
import { RetryLater } from "./retry-later.js";

export const MEDIA_FINGERPRINT_QUEUE = "media-fingerprint";
export const FINGERPRINT_PER_TICK = 20;

/** The stored fingerprint text for a local clean file, or null (unreadable / too short / too flat). Never throws. */
export async function fingerprintFile(path: string, durationS?: number | null): Promise<string | null> {
  try {
    const g = await grabPosterAndFingerprintFrames(path, { durationS }); // one ffmpeg process (falls back to one per frame)
    return fingerprintFromFrames(g.durationS, g.frames);
  } catch {
    return null;
  }
}

/**
 * Ingest: the poster JPEG (written to `posterOut`) AND the fingerprint from ONE ffmpeg process. The fingerprint is
 * byte-identical to `fingerprintFile`'s for the same file. Never throws: no poster = posterOk false, no fingerprint = null.
 */
export async function posterAndFingerprintFile(path: string, posterOut: string, durationS?: number | null): Promise<{ posterOk: boolean; fingerprint: string | null }> {
  try {
    const g = await grabPosterAndFingerprintFrames(path, { durationS, posterOut });
    return { posterOk: g.posterOk, fingerprint: fingerprintFromFrames(g.durationS, g.frames) };
  } catch {
    return { posterOk: false, fingerprint: null };
  }
}

export type Fingerprinter = (path: string, durationS?: number | null) => Promise<string | null>;

/**
 * Right after a media row is created from `path`: store its fingerprint. Best effort: a failure logs one line (no
 * path, no id beyond 8 chars) and leaves fingerprint_at null, so the backfill tick tries again from R2.
 */
export async function fingerprintNewMedia(
  db: Queryable,
  mediaId: string,
  path: string,
  durationS: number | null | undefined,
  o: { fingerprint?: Fingerprinter; log?: (line: string) => void; tag?: string } = {},
): Promise<string | null> {
  try {
    const fp = await (o.fingerprint ?? fingerprintFile)(path, durationS);
    if (fp) await storeFingerprint(db, mediaId, fp);
    return fp;
  } catch (err) {
    (o.log ?? console.log)(`[${o.tag ?? "media"}] fingerprint skipped for ${mediaId.slice(0, 8)}: ${(err as Error)?.name ?? "error"} (the backfill tick retries)`);
    return null;
  }
}

export interface MediaFingerprintDeps {
  db: Queryable;
  storage: MediaStorage | null;
  hasFfmpeg?: () => Promise<boolean>;
  fingerprint?: Fingerprinter;
  limit?: number;
  tmpDir?: () => string;
  /** Tests only: consider only these media ids. */
  onlyMediaIds?: string[];
  now?: () => Date;
}

/** Clips (media ids) whose file couldn't be fetched: left alone for a while. */
const retry = new RetryLater();

export interface FingerprintSummary {
  done: number;
  /** Attempted, but no fingerprint could be made (stamped, not retried). */
  empty: number;
  /** Not fetched or not stored (not stamped, retried later). */
  failed: number;
  skipped: "no-storage" | "no-ffmpeg" | null;
}

export async function runMediaFingerprintOnce(d: MediaFingerprintDeps): Promise<FingerprintSummary> {
  if (!d.storage) return { done: 0, empty: 0, failed: 0, skipped: "no-storage" };
  if (!(await (d.hasFfmpeg ?? (() => hasBinary("ffmpeg")))())) return { done: 0, empty: 0, failed: 0, skipped: "no-ffmpeg" };
  const nowMs = (d.now?.() ?? new Date()).getTime();
  const { rows } = await d.db.query(
    `select id, r2_key, duration_s from media
      where fingerprint_at is null and r2_key is not null and r2_key like 'library/%'
        and ($2::uuid[] is null or id = any($2)) and id <> all($3::uuid[])
      order by created_at desc
      limit $1`,
    [Math.min(d.limit ?? FINGERPRINT_PER_TICK, FINGERPRINT_PER_TICK), d.onlyMediaIds ?? null, retry.resting(nowMs)],
  );
  const s: FingerprintSummary = { done: 0, empty: 0, failed: 0, skipped: null };
  for (const row of rows as Array<{ id: string; r2_key: string; duration_s: string | number | null }>) {
    const tmp = (d.tmpDir ?? (() => mkdtempSync(join(tmpdir(), "autopilot-fp-"))))();
    try {
      const file = join(tmp, "clip.mp4");
      await d.storage.download(row.r2_key, file);
      const dur = row.duration_s == null ? null : Number(row.duration_s);
      const fp = await withFfmpeg("background", () => (d.fingerprint ?? fingerprintFile)(file, dur));
      await storeFingerprint(d.db, row.id, fp);
      retry.ok(row.id);
      if (fp) s.done++;
      else s.empty++;
    } catch {
      retry.fail(row.id, nowMs);
      s.failed++;
    } finally {
      rmSync(tmp, { recursive: true, force: true }); // the tick's own temp dir only
    }
  }
  return s;
}

export async function registerMediaFingerprintJob(boss: PgBoss, deps: MediaFingerprintDeps): Promise<void> {
  await boss.createQueue(MEDIA_FINGERPRINT_QUEUE);
  await boss.work(MEDIA_FINGERPRINT_QUEUE, { batchSize: 1 }, async () => {
    const r = await runMediaFingerprintOnce(deps);
    if (r.done || r.empty || r.failed) console.log(`[media-fingerprint] ${r.done} fingerprinted, ${r.empty} without one, ${r.failed} failed (retried later)`);
  });
  await boss.schedule(MEDIA_FINGERPRINT_QUEUE, "*/5 * * * *", undefined, { singletonKey: "media-fingerprint", expireInSeconds: 60 * 60, retryLimit: 0 });
}
