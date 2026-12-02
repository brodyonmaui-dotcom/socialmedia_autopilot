// F28 Instagram catch-up: the creator's own Instagram reels (mostly made by hand in Edits) become TikTok and YouTube
// DRAFTS, without a manual download, and nothing is ever re-posted to Instagram.
//
//   list own reels (media_url in memory only) → classify (core catchup.ts: fetchable / music-url / no-file /
//   already-elsewhere / skip / check, series held in day order) → for each reel to draft, oldest first, one at a time:
//   download to a temp file → strip ALL metadata + location re-check → hash → poster + fingerprint (one ffmpeg) →
//   duration + fingerprint "already there?" checks → upload library/<sha>.mp4 → ONE transaction:
//     media row (source 'ig-catchup', ig_media_id unique) → TikTok / YouTube DRAFTS in a catch-up batch per week (the
//     clip goes to 'scheduled') → THEN the Instagram post recorded as 'published' (+ account_posts linked).
//   The order matters: the 0019 trigger locks a clip that is published with nothing pending, and drafts inserted after
//   the Instagram record would be refused. Migration 0021's guard refuses any pending Instagram post for these clips.
//
// Never: an Instagram post, an approval, a stored media_url, a location field. Everything lands as a draft that the
// creator approves on the phone (non-negotiable 2). `--apply` and the daily job refuse unless
// settings.ig_catchup_probe_ok = true; the daily job also needs settings.ig_catchup_auto = true (default off).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildVideoIndex,
  catchupCaptions,
  catchupTopic,
  catchupWeekOf,
  CATCHUP_TARGETS,
  classifyReel,
  classifyVideoUse,
  classOf,
  createCatchupPlanner,
  guessCatchupVideoType,
  guessPillar,
  holdSeriesGaps,
  judgePost,
  localDate,
  localClock12,
  seriesOf,
  seriesOrdered,
  verdictElsewhere,
  videoFamily,
  type CatchupClass,
  type CaughtUp,
  type CatchupExistingPost,
  type CatchupPlanner,
  type CatchupTarget,
  type ReelPlan,
  type SourcePost,
  type TargetPost,
} from "@autopilot/core";
import {
  captionPrefix,
  downloadMediaUrl,
  DownloadRefusedError,
  fetchZernioTikTokHistory,
  IG_CATCHUP_LOOKBACK_DAYS,
  listOwnReels,
  type FetchLike,
  type OwnReel,
  type OwnReelsResult,
} from "@autopilot/adapters";
import { getSetting, isClipLockedError, loadCadence, loadVideoUses, recentVideoUse, SCHEDULABLE_SQL, setSetting, storeFingerprint, VIDEO_INDEX_SQL, videoIdentityOf } from "@autopilot/db";
import { checkRemuxDuration, FixError, hasBinary, pendingQaResult, sha256File, withFfmpeg, type MediaStorage } from "@autopilot/media";
import { blocklistFromEnv, lintText } from "@autopilot/research";
import { QUEUES } from "../queue.js";
import { ffmpegIngestRunner, LOCATION_SURVIVED, type IngestRunner } from "./media-ingest.js";
import type { ConnectPool, CronBoss, Queryable } from "./weekly-draft.js";

export const IG_CATCHUP_SOURCE = "ig-catchup";
export const IG_CATCHUP_ORIGIN = "ig-catchup";
/** settings keys (all jsonb; absent = off / empty). */
export const PROBE_OK_KEY = "ig_catchup_probe_ok";
export const AUTO_KEY = "ig_catchup_auto";
export const EXCLUDE_KEY = "ig_catchup_exclude";
export const STATE_KEY = "ig_catchup_state";
/** Off by default: MUSIC reels with a file are NOT downloaded (the 2026-12-01 rule); true = TikTok inbox drafts for them. */
export const MUSIC_INBOX_KEY = "ig_catchup_music_inbox";
/** Daily 04:10 creator-local (pg-boss `tz`). */
export const IG_CATCHUP_CRON = "10 4 * * *";
/** At most this many reels downloaded + drafted per daily run; the CLI's --max default. */
export const DAILY_MAX = 10;
export const APPLY_MAX_DEFAULT = 25;
/** The daily run re-reads this far behind the last fully handled reel (ig_media_id makes the overlap harmless). */
const OVERLAP_DAYS = 2;
/** A reel whose download failed this many runs goes to "Needs your file" instead of being retried forever. */
export const MAX_FAILED_RUNS = 3;
/** Session advisory lock: one catch-up run at a time across the worker and the CLI. 0x0f280001 ("F28"). */
export const IG_CATCHUP_LOCK_KEY = 0x0f280001;
const FAR_FUTURE = "9999-12-31T00:00:00.000Z";
const DAY_MS = 86_400_000;

export const REFUSED: Record<string, string> = {
  "no-probe-flag": "refused: run ./infra/probe.sh ig-media, look at the result, then set settings.ig_catchup_probe_ok = true (docs/runbooks/catchup.md)",
  "auto-off": "skipped: the daily catch-up is off (settings.ig_catchup_auto is not true)",
  "no-instagram": "refused: META_ACCESS_TOKEN and IG_USER_ID are not set",
  "no-tz": "refused: TZ_CREATOR is not set (slots and weeks are creator-local)",
  "no-storage": "refused: storage (R2) is not set up",
  "no-ffmpeg": "refused: ffmpeg is not installed here (run it in the worker image: ./infra/probe.sh catchup …)",
  busy: "skipped: another catch-up run is in progress",
};

export interface IgCatchupDeps {
  db: ConnectPool;
  storage: MediaStorage | null;
  instagram: { accessToken: string; igUserId: string; graphVersion?: string } | null;
  zernio: { apiKey: string; accountId: string } | null;
  timeZone: string | undefined;
  /** Platform reads (Instagram list, Zernio history). Default: global fetch. */
  fetch?: FetchLike;
  /** The media_url download (default downloadMediaUrl over `fetch`). */
  download?: (url: string, toPath: string) => Promise<unknown>;
  runner?: IngestRunner;
  hasFfmpeg?: () => Promise<boolean>;
  /** PRIVACY_BLOCKLIST terms for the place lint (default blocklistFromEnv()). */
  blocklist?: string[];
  log?: (line: string) => void;
  tmpDir?: () => string;
  now?: () => Date;
  ffmpegTimeoutMs?: number;
}

export interface IgCatchupOptions {
  mode: "plan" | "apply";
  /** Apply: at most this many reels downloaded and drafted (default 25; the daily job uses 10). */
  max?: number;
  /** Oldest IG post considered (default: 120 days back; daily: from the last fully handled reel). */
  since?: Date;
  /** The daily job (needs settings.ig_catchup_auto too). */
  auto?: boolean;
}

/** "needs-file" = this run found it can't use Instagram's file (no file, music, location survived): handled, listed. */
export type RowOutcome = "planned" | "drafted" | "elsewhere" | "failed" | "needs-file" | "not-reached" | "none";

export interface CatchupRow {
  plan: ReelPlan;
  topic: string | null;
  /** Planned (plan mode) or created (apply) times per platform, ISO. */
  at: Partial<Record<CatchupTarget, string>>;
  outcome: RowOutcome;
  note: string;
  judge?: Partial<Record<CatchupTarget, number>>;
}

export interface NeedsFileEntry {
  permalink: string;
  date: string;
  captionStart: string;
  why: string;
}

export interface IgCatchupResult {
  mode: "plan" | "apply";
  refused: keyof typeof REFUSED | null;
  since: string | null;
  listing: Pick<OwnReelsResult, "requests" | "stoppedBy" | "error" | "audioField"> | null;
  rows: CatchupRow[];
  counts: Record<CatchupClass, number>;
  /** Draft posts created (TikTok + YouTube). */
  drafts: number;
  /** Reels downloaded and checked this run (apply). */
  processed: number;
  /** Reels that got at least one draft. */
  draftedReels: number;
  failed: number;
  notReached: number;
  needsFile: NeedsFileEntry[];
  notes: string[];
}

interface CatchupState {
  lastRunAt?: string;
  /** Every reel up to this IG timestamp is handled (the daily run starts just before it). */
  through?: string;
  failures?: Record<string, number>;
  /** Reels whose Instagram file can't be used (location survived the strip, no file, music): never downloaded again. */
  needsFileIds?: Record<string, string>;
  needsFile?: NeedsFileEntry[];
  counts?: Partial<Record<CatchupClass, number>>;
}

const emptyCounts = (): Record<CatchupClass, number> => ({ fetchable: 0, "music-url": 0, "no-file": 0, "already-elsewhere": 0, skip: 0, check: 0 });
const result = (mode: "plan" | "apply", refused: IgCatchupResult["refused"] = null): IgCatchupResult => ({
  mode,
  refused,
  since: null,
  listing: null,
  rows: [],
  counts: emptyCounts(),
  drafts: 0,
  processed: 0,
  draftedReels: 0,
  failed: 0,
  notReached: 0,
  needsFile: [],
  notes: [],
});

export async function probeFlagOk(db: Queryable): Promise<boolean> {
  return (await getSetting<unknown>(db, PROBE_OK_KEY)) === true;
}
export async function autoOn(db: Queryable): Promise<boolean> {
  return (await getSetting<unknown>(db, AUTO_KEY)) === true;
}

/** "@someone" → "@…" (other people's handles are never stored). */
const maskMentions = (s: string) => s.replace(/(^|[^\w])@[\w.]{1,30}/gu, "$1@…");

/** The place lint (CLAUDE.md non-negotiable 5): true when `text` names no place / whereabouts / blocklisted term. */
export function placeFree(blocklist: string[]) {
  return (text: string) => !lintText({ text, kind: "hook", blocklist }).issues.some((i) => i.rule.startsWith("privacy."));
}

// ---- What is already elsewhere (read-only) -----------------------------------------------------------------------

interface Context {
  /** Reels an earlier run made a clip from, with what is on each platform (done per platform). */
  caughtUp: Map<string, CaughtUp>;
  appPosted: Set<string>;
  excluded: Set<string>;
  musicInbox: boolean;
  youtube: TargetPost[];
  youtubeCoverage?: string;
  tiktok: TargetPost[];
  tiktokCoverage?: string;
  notes: string[];
}

async function loadContext(d: IgCatchupDeps, fetchImpl: FetchLike): Promise<Context> {
  const db = d.db;
  const notes: string[] = [];
  const latest = (platform: CatchupTarget) =>
    `(select bi.status from batch_items bi where bi.media_id = m.id and bi.platform = '${platform}' order by (bi.status = 'rejected'), bi.created_at desc limit 1)`;
  const caughtUp = new Map(
    ((await db.query(`select m.id, m.ig_media_id, m.lifecycle, ${SCHEDULABLE_SQL("m")} as schedulable, ${latest("youtube")} as youtube, ${latest("tiktok")} as tiktok
                          from media m where m.ig_media_id is not null`)).rows as Array<{ id: string; ig_media_id: string; lifecycle: string; schedulable: boolean; youtube: string | null; tiktok: string | null }>).map((r) => [
      String(r.ig_media_id),
      { mediaId: String(r.id), lifecycle: String(r.lifecycle), schedulable: r.schedulable === true, items: { ...(r.youtube ? { youtube: r.youtube } : {}), ...(r.tiktok ? { tiktok: r.tiktok } : {}) } },
    ]),
  );
  const appPosted = new Set(
    ((await db.query(`select platform_post_id from batch_items where platform = 'instagram' and platform_post_id is not null and coalesce(origin, '') <> $1`, [IG_CATCHUP_ORIGIN])).rows as Array<{ platform_post_id: string }>).map((r) =>
      String(r.platform_post_id),
    ),
  );
  const ex = await getSetting<unknown>(db, EXCLUDE_KEY);
  const excluded = new Set(Array.isArray(ex) ? ex.filter((x): x is string => typeof x === "string").map((x) => x.trim()) : []);
  // Our own items on each platform (anything not failed or plainly rejected), with the clip's length.
  const own = (await db.query(
    `select bi.id, bi.platform, coalesce(bi.title, '') as title, bi.caption, coalesce(bi.scheduled_for, bi.updated_at) as at, m.duration_s
       from batch_items bi join media m on m.id = bi.media_id
      where bi.platform in ('youtube','tiktok') and bi.status <> 'failed'
        and (bi.status <> 'rejected' or (select e.detail->>'reason' from batch_item_events e where e.batch_item_id = bi.id and e.kind = 'reject' order by e.at desc, e.id desc limit 1) = 'already-posted')`,
  )).rows as Array<{ id: string; platform: CatchupTarget; title: string; caption: string; at: Date | string; duration_s: string | number | null }>;
  const toTarget = (r: (typeof own)[number]): TargetPost => ({
    id: String(r.id),
    text: r.platform === "youtube" ? `${r.title}\n${r.caption}` : r.caption,
    timestamp: new Date(r.at).toISOString(),
    via: "outbox",
    durationS: r.duration_s == null ? null : Number(r.duration_s),
  });
  const youtube = own.filter((r) => r.platform === "youtube").map(toTarget);
  const tiktok = own.filter((r) => r.platform === "tiktok").map(toTarget);
  // YouTube: account_posts (the account-ingest job's view of the channel, incl. uploads made by hand), with durations.
  const yt = (await db.query(`select platform_post_id, coalesce(title, '') as title, coalesce(caption, '') as caption, published_at, duration_s, first_seen_at from account_posts where platform = 'youtube'`)).rows as Array<{
    platform_post_id: string;
    title: string;
    caption: string;
    published_at: Date | string;
    duration_s: string | number | null;
    first_seen_at: Date | string;
  }>;
  for (const r of yt) youtube.push({ id: String(r.platform_post_id), text: `${r.title}\n${r.caption}`, timestamp: new Date(r.published_at).toISOString(), via: "platform", durationS: r.duration_s == null ? null : Number(r.duration_s) });
  // The account-ingest reads 60 days back per run, so the listing covers from (first ingest − 60 days).
  const firstSeen = yt.map((r) => new Date(r.first_seen_at).getTime()).filter(Number.isFinite);
  const youtubeCoverage = firstSeen.length ? new Date(Math.min(...firstSeen) - 60 * DAY_MS).toISOString() : FAR_FUTURE;
  if (!firstSeen.length) notes.push("no YouTube account history read yet (account analytics): YouTube is \"check\" unless our own items match");
  // TikTok: our own items + Zernio's history (synced, live 25, its queue), as the backfill skill does.
  let tiktokCoverage: string | undefined;
  if (d.zernio) {
    const h = await fetchZernioTikTokHistory({ apiKey: d.zernio.apiKey, accountId: d.zernio.accountId, fetch: fetchImpl });
    tiktok.push(...h.posts);
    notes.push(...h.notes.map((n) => `tiktok: ${n}`));
    tiktokCoverage = h.ok ? h.coverageFrom : FAR_FUTURE;
    if (!h.ok) notes.push("TikTok history unreadable: TikTok is \"check\" unless our own items match");
  } else {
    tiktokCoverage = FAR_FUTURE;
    notes.push("no Zernio keys: TikTok is \"check\" unless our own items match");
  }
  const musicInbox = (await getSetting<unknown>(db, MUSIC_INBOX_KEY)) === true;
  return { caughtUp, appPosted, excluded, musicInbox, youtube, youtubeCoverage, tiktok, tiktokCoverage, notes };
}

const asSource = (r: OwnReel): SourcePost => ({ id: r.id, caption: r.caption, timestamp: r.timestamp, permalink: r.permalink, licensedAudio: !r.hasFile });

function classifyAll(reels: OwnReel[], ctx: Context, now: Date): ReelPlan[] {
  const ordered = seriesOrdered(reels, (r) => r.timestamp, (r) => seriesOf(r.caption));
  const plans = ordered.map((reel) =>
    classifyReel(reel, {
      now,
      caughtUp: ctx.caughtUp,
      excluded: ctx.excluded,
      appPosted: ctx.appPosted,
      musicInbox: ctx.musicInbox,
      verdicts: {
        youtube: verdictElsewhere(asSource(reel), ctx.youtube, { prefixOf: captionPrefix, coverageFrom: ctx.youtubeCoverage }),
        tiktok: verdictElsewhere(asSource(reel), ctx.tiktok, { prefixOf: captionPrefix, coverageFrom: ctx.tiktokCoverage }),
      },
    }),
  );
  return holdSeriesGaps(plans);
}

const draftPlatforms = (p: ReelPlan): CatchupTarget[] => CATCHUP_TARGETS.filter((t) => p.platforms[t].plan === "draft" || p.platforms[t].plan === "inbox-draft");

// ---- Slots ---------------------------------------------------------------------------------------------------------

async function loadPlanner(db: Queryable, now: Date, timeZone: string): Promise<CatchupPlanner> {
  const [cadence, rows] = await Promise.all([
    loadCadence(db),
    db.query(
      `select platform, scheduled_for, coalesce(origin, '') = $2 as catchup, coalesce(trial->>'tiktokDraft', '') = 'true' as inbox
         from batch_items where scheduled_for is not null and status <> 'rejected' and scheduled_for >= $1::timestamptz`,
      [new Date(now.getTime() - DAY_MS).toISOString(), IG_CATCHUP_ORIGIN],
    ),
  ]);
  const existing: CatchupExistingPost[] = (rows.rows as Array<{ platform: CatchupExistingPost["platform"]; scheduled_for: Date | string; catchup: boolean; inbox: boolean }>).map((r) => ({
    platform: r.platform,
    scheduledFor: new Date(r.scheduled_for).toISOString(),
    catchup: r.catchup === true,
    inboxDraft: r.inbox === true,
  }));
  return createCatchupPlanner({ cadence, timeZone, now, existing });
}

// ---- Fingerprint: the same video already scheduled / published on the platform (F26 guard, video families) ----------

const SELF = "00000000-0000-4000-8000-0000000f2800";

export async function fingerprintVerdicts(
  db: Queryable,
  q: { fingerprint: string | null; durationS: number | null; sourcePath: string; platforms: CatchupTarget[]; now: Date },
): Promise<Partial<Record<CatchupTarget, { plan: "posted" | "check"; reason: string }>>> {
  const out: Partial<Record<CatchupTarget, { plan: "posted" | "check"; reason: string }>> = {};
  if (!q.fingerprint || q.platforms.length === 0) return out;
  const rows = ((await db.query(VIDEO_INDEX_SQL)).rows as Array<Record<string, unknown>>).map(videoIdentityOf);
  const ix = buildVideoIndex([...rows, { id: SELF, derivedFrom: null, parents: [], fingerprint: q.fingerprint, sourcePath: q.sourcePath, durationS: q.durationS, newEdits: false }]);
  const family = videoFamily(ix, SELF);
  family.delete(SELF);
  if (family.size === 0) return out;
  const uses = await loadVideoUses(db, { mediaIds: [...family.keys()], platforms: q.platforms });
  for (const p of q.platforms) {
    const use = classifyVideoUse({ mediaId: SELF, platform: p, scheduledFor: null }, uses, (m) => family.get(m) ?? null, q.now);
    if (use.hits.some((h) => h.relation === "same")) out[p] = { plan: "posted", reason: `the same video is already ${use.hits.some((h) => h.relation === "same" && h.wentOut) ? "posted" : "scheduled"} on ${p} (library clip)` };
    else if (use.hits.length) out[p] = { plan: "check", reason: `footage of it is already on ${p} (an edit): check by hand` };
  }
  return out;
}

// ---- The write: drafts first, then the Instagram record (one transaction) --------------------------------------------

export interface RecordInput {
  reel: OwnReel;
  platforms: Array<{ platform: CatchupTarget; inboxDraft: boolean }>;
  captions: { youtube: { title: string; caption: string }; tiktok: { caption: string } };
  /** A new clip from the download, or (existingId) the clip an earlier run made: then only the missing drafts are added. */
  media: {
    existingId?: undefined;
    contentHash: string;
    r2Key: string;
    posterKey: string | null;
    sourcePath: string;
    durationS: number;
    width: number;
    height: number;
    capturedAt: string | null;
    qa: unknown;
    pillar: string;
    videoType: "trading" | null;
    topic: string | null;
    fingerprint: string | null;
  } | { existingId: string };
  now: Date;
  timeZone: string;
}

export type RecordOutcome =
  | { kind: "drafted"; mediaId: string; items: Array<{ platform: CatchupTarget; itemId: string; scheduledFor: string; batchId: string }>; igItemId: string | null; noSlot: CatchupTarget[] }
  | { kind: "skipped"; reason: "done" | "in-library" | "no-slot" | "locked" };

export const catchupIngestKey = (igId: string, platform: "instagram" | CatchupTarget) => `ig-catchup:${igId}:${platform}`;

/**
 * ONE transaction: lock the weeks it writes to (sorted) → slots planned after the lock → media row (ig_media_id unique:
 * a re-run inserts nothing) → the TikTok / YouTube drafts (clip → scheduled) → the Instagram post as 'published' →
 * account_posts linked. Returns "skipped" (rolled back) when the reel is already done, its file is already in the
 * library, or no slot is free in the horizon.
 */
export async function recordCatchup(pool: ConnectPool, x: RecordInput): Promise<RecordOutcome> {
  const client = await pool.connect();
  const locked = new Set<string>();
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      await client.query("begin");
      for (const w of [...locked].sort()) await client.query(`select pg_advisory_xact_lock(hashtext('batch-week:' || $1::text))`, [w]);
      const planner = await loadPlanner(client, x.now, x.timeZone);
      const picks = x.platforms.map((p) => ({ ...p, at: planner.pick(p.platform, { inboxDraft: p.inboxDraft }) }));
      const weeks = new Set([catchupWeekOf(x.reel.timestamp, x.timeZone), ...picks.filter((p) => p.at).map((p) => catchupWeekOf(p.at!, x.timeZone))]);
      if ([...weeks].some((w) => !locked.has(w))) {
        // Lock every week this write touches, in sorted order, up front (never a lock taken out of order: no deadlock).
        await client.query("rollback");
        for (const w of weeks) locked.add(w);
        continue;
      }
      const placed = picks.filter((p) => p.at);
      if (placed.length === 0) {
        await client.query("rollback");
        return { kind: "skipped", reason: "no-slot" };
      }
      const m = x.media;
      let mediaId: string | undefined;
      if (m.existingId !== undefined) {
        mediaId = (await client.query(`select id from media where id = $1 and ig_media_id = $2`, [m.existingId, x.reel.id])).rows[0]?.id as string | undefined;
        if (!mediaId) {
          await client.query("rollback");
          return { kind: "skipped", reason: "done" };
        }
      } else {
      const ins = await client.query(
        `insert into media (content_hash, source_path, r2_key, duration_s, width, height, pillar, status, qa, captured_at, poster_key, qa_checked_at,
                            role, video_type, topic, source, ig_media_id)
         values ($1, $2, $3, $4, $5, $6, $7, 'ready', $8::jsonb, $9, $10, null, 'final', $11, $12, $13, $14)
         on conflict do nothing
         returning id`,
        [m.contentHash, m.sourcePath, m.r2Key, m.durationS, m.width, m.height, m.pillar, JSON.stringify(m.qa), m.capturedAt, m.posterKey, m.videoType, m.topic, IG_CATCHUP_SOURCE, x.reel.id],
      );
      mediaId = ins.rows[0]?.id as string | undefined;
      if (!mediaId) {
        const done = (await client.query(`select 1 from media where ig_media_id = $1`, [x.reel.id])).rows.length > 0;
        await client.query("rollback");
        return { kind: "skipped", reason: done ? "done" : "in-library" };
      }
      await storeFingerprint(client, mediaId, m.fingerprint);
      }

      const batches = new Map<string, string>();
      const batchFor = async (week: string): Promise<string> => {
        const have = batches.get(week);
        if (have) return have;
        const found = await client.query(
          `select b.id from batches b where b.week_start = $1::date and b.status <> 'archived'
              and exists (select 1 from batch_items bi where bi.batch_id = b.id and bi.origin = $2)
            order by b.created_at desc, b.id desc limit 1`,
          [week, IG_CATCHUP_ORIGIN],
        );
        const id = (found.rows[0]?.id as string | undefined) ?? ((await client.query(`insert into batches (week_start, status) values ($1::date, 'draft') returning id`, [week])).rows[0].id as string);
        batches.set(week, id);
        return id;
      };

      // 1. The drafts (status 'draft', never approved here): the lifecycle trigger moves the clip to 'scheduled'.
      const items: Array<{ platform: CatchupTarget; itemId: string; scheduledFor: string; batchId: string }> = [];
      for (const p of placed) {
        const batchId = await batchFor(catchupWeekOf(p.at!, x.timeZone));
        const caption = p.platform === "youtube" ? x.captions.youtube.caption : x.captions.tiktok.caption;
        const title = p.platform === "youtube" ? x.captions.youtube.title : null;
        const r = await client.query(
          `insert into batch_items (batch_id, media_id, platform, caption, title, scheduled_for, status, origin, ingest_key, trial, created_at, updated_at)
           values ($1, $2, $3, $4, $5, $6::timestamptz, 'draft', $7, $8, $9::jsonb, $10, $10)
           on conflict (ingest_key) where ingest_key is not null do nothing
           returning id`,
          [batchId, mediaId, p.platform, caption, title, p.at, IG_CATCHUP_ORIGIN, catchupIngestKey(x.reel.id, p.platform), p.inboxDraft ? JSON.stringify({ tiktokDraft: true }) : null, x.now],
        );
        const itemId = r.rows[0]?.id as string | undefined;
        if (!itemId) continue;
        await client.query(`insert into batch_item_events (batch_item_id, kind, from_status, to_status, detail, session_id, at) values ($1, 'add', null, 'draft', $2::jsonb, null, $3)`, [
          itemId,
          JSON.stringify({ origin: IG_CATCHUP_ORIGIN, igMediaId: x.reel.id, ...(p.inboxDraft ? { tiktokDraft: true } : {}) }),
          x.now,
        ]);
        items.push({ platform: p.platform, itemId, scheduledFor: p.at!, batchId });
      }
      if (items.length === 0) {
        await client.query("rollback");
        return { kind: "skipped", reason: "done" };
      }

      // An earlier run's clip: its Instagram record exists already; only the missing drafts were added.
      if (m.existingId !== undefined) {
        for (const b of new Set(items.map((i) => i.batchId))) await client.query(`update batches set updated_at = $2 where id = $1`, [b, x.now]);
        await client.query("commit");
        return { kind: "drafted", mediaId, items, igItemId: null, noSlot: picks.filter((p) => !p.at).map((p) => p.platform) };
      }

      // 2. THEN the Instagram post, recorded as published (history, never a pending post): the duplicate guard and the
      //    0021 trigger now keep this video off Instagram, and the calendar shows the real post.
      const igBatch = await batchFor(catchupWeekOf(x.reel.timestamp, x.timeZone));
      const ig = await client.query(
        `insert into batch_items (batch_id, media_id, platform, caption, title, scheduled_for, status, origin, ingest_key, platform_post_id, platform_post_url, created_at, updated_at)
         values ($1, $2, 'instagram', $3, null, $4::timestamptz, 'published', $5, $6, $7, $8, $9, $9)
         on conflict (ingest_key) where ingest_key is not null do nothing
         returning id`,
        [igBatch, mediaId, maskMentions(x.reel.caption), x.reel.timestamp, IG_CATCHUP_ORIGIN, catchupIngestKey(x.reel.id, "instagram"), x.reel.id, x.reel.permalink, x.now],
      );
      const igItemId = ig.rows[0]?.id as string | undefined;
      if (!igItemId) throw new Error("ig-catchup: the Instagram record already exists for a new clip");
      await client.query(`insert into batch_item_events (batch_item_id, kind, from_status, to_status, detail, session_id, at) values ($1, 'add', null, 'published', $2::jsonb, null, $3)`, [
        igItemId,
        JSON.stringify({ origin: IG_CATCHUP_ORIGIN, igMediaId: x.reel.id, recorded: "posted on Instagram by hand" }),
        x.now,
      ]);
      await client.query(
        `update account_posts set batch_item_id = $1, matched_by = $3, updated_at = $4 where platform = 'instagram' and platform_post_id = $2 and batch_item_id is null`,
        [igItemId, x.reel.id, IG_CATCHUP_ORIGIN, x.now],
      );
      for (const b of new Set(items.map((i) => i.batchId))) await client.query(`update batches set updated_at = $2 where id = $1`, [b, x.now]);
      await client.query("commit");
      return { kind: "drafted", mediaId, items, igItemId, noSlot: picks.filter((p) => !p.at).map((p) => p.platform) };
    }
    throw new Error("ig-catchup: the slots kept moving to unlocked weeks; try again");
  } catch (err) {
    await client.query("rollback").catch(() => {});
    if (isClipLockedError(err)) return { kind: "skipped", reason: "locked" };
    throw err;
  } finally {
    client.release();
  }
}

// ---- One reel: download → strip → checks → upload → record ------------------------------------------------------

type ReelOutcome =
  | { kind: "drafted"; at: Partial<Record<CatchupTarget, string>>; elsewhere: Partial<Record<CatchupTarget, string>>; noSlot: CatchupTarget[]; judge: Partial<Record<CatchupTarget, number>> }
  | { kind: "elsewhere"; reasons: Partial<Record<CatchupTarget, { plan: "posted" | "check"; reason: string }>> }
  | { kind: "skipped"; reason: string }
  | { kind: "failed"; reason: string; needsFile: boolean };

interface RunCtx {
  d: IgCatchupDeps;
  now: Date;
  timeZone: string;
  runner: IngestRunner;
  isPlaceFree: (t: string) => boolean;
  blocklist: string[];
  recent: Record<CatchupTarget, string[]>;
  ctx: Context;
  log: (l: string) => void;
}

/** Captions: the IG caption adapted per platform; the judge runs on the result; a place → empty ("needs a caption"). */
function draftCaptions(rc: RunCtx, reel: OwnReel, platforms: CatchupTarget[], durationS: number | null) {
  const topic = catchupTopic(reel.caption, rc.isPlaceFree);
  const captions = catchupCaptions(reel.caption, topic);
  const judge: Partial<Record<CatchupTarget, number>> = {};
  const lint = (text: string, kind: "caption" | "title") => lintText({ text, kind, blocklist: rc.blocklist }).issues.filter((i) => i.rule.startsWith("privacy."));
  for (const p of platforms) {
    const c = p === "youtube" ? captions.youtube : captions.tiktok;
    const j = judgePost({ platform: p, caption: c.caption, title: p === "youtube" ? captions.youtube.title : null, durationS, recent: { captions: rc.recent[p] }, lint });
    if (j.checks.some((x) => x.id === "lint" && x.level === "block")) {
      if (p === "youtube") captions.youtube = { title: "", caption: "" };
      else captions.tiktok = { caption: "" };
      rc.log(`[ig-catchup] ${p} caption left empty for ${reel.id}: the place check flagged it`);
    }
    judge[p] = j.score;
  }
  return { topic, captions, judge };
}

/** Map a recordCatchup result to the reel's outcome (shared by a fresh download and an earlier run's clip). */
function outcomeOf(rec: RecordOutcome, rc: RunCtx, captions: ReturnType<typeof draftCaptions>["captions"], found: Partial<Record<CatchupTarget, { plan: "posted" | "check"; reason: string }>>, judge: Partial<Record<CatchupTarget, number>>, left: CatchupTarget[]): ReelOutcome {
  // No slot in the horizon: not handled, so the next run tries again (bounded like a failed download).
  if (rec.kind === "skipped" && rec.reason === "no-slot") return { kind: "failed", reason: "no free slot in the next 180 days", needsFile: false };
  // The 0019 guard refused (the clip turned posted / archived meanwhile): Check, never drafted.
  if (rec.kind === "skipped" && rec.reason === "locked") return { kind: "elsewhere", reasons: { ...found, ...Object.fromEntries(left.map((p) => [p, { plan: "check" as const, reason: "the clip can't be scheduled any more (posted or archived): add it by hand if you still want it" }])) } };
  if (rec.kind === "skipped") return { kind: "skipped", reason: rec.reason === "done" ? "caught up meanwhile" : "this exact file is already in the library" };
  for (const i of rec.items) rc.recent[i.platform].unshift(i.platform === "youtube" ? captions.youtube.caption : captions.tiktok.caption);
  const at: Partial<Record<CatchupTarget, string>> = {};
  for (const i of rec.items) at[i.platform] = i.scheduledFor;
  const elsewhere: Partial<Record<CatchupTarget, string>> = {};
  for (const [p, v] of Object.entries(found)) elsewhere[p as CatchupTarget] = `${v!.plan}: ${v!.reason}`;
  return { kind: "drafted", at, elsewhere, noSlot: rec.noSlot, judge };
}

/**
 * A platform an earlier run didn't reach (the reel waited for an earlier episode, or had no slot): draft it from the
 * clip that run made. No download. Same checks: YouTube length, the same video already on the platform (F26 guard).
 */
async function draftExisting(rc: RunCtx, plan: ReelPlan, platforms: CatchupTarget[]): Promise<ReelOutcome> {
  const reel = plan.reel as OwnReel;
  const m = (await rc.d.db.query(`select id, duration_s from media where id = $1`, [plan.mediaId])).rows[0] as { id: string; duration_s: string | number | null } | undefined;
  if (!m) return { kind: "skipped", reason: "the clip is gone from the library" };
  const durationS = m.duration_s == null ? null : Number(m.duration_s);
  const found: Partial<Record<CatchupTarget, { plan: "posted" | "check"; reason: string }>> = {};
  for (const p of platforms) {
    if (p === "youtube" && durationS != null) {
      const v = verdictElsewhere(asSource(reel), rc.ctx.youtube, { prefixOf: captionPrefix, coverageFrom: rc.ctx.youtubeCoverage, durationS });
      if (v.verdict !== "missing") found.youtube = { plan: v.verdict === "posted" ? "posted" : "check", reason: v.reason };
    }
    if (found[p]) continue;
    const use = await recentVideoUse(rc.d.db, { mediaId: m.id, platform: p, now: rc.now });
    if (use.hits.some((h) => h.relation === "same")) found[p] = { plan: "posted", reason: `the same video is already on ${p} (library clip)` };
    else if (use.hits.length) found[p] = { plan: "check", reason: `footage of it is already on ${p} (an edit): check by hand` };
  }
  const left = platforms.filter((p) => !found[p]);
  if (left.length === 0) return { kind: "elsewhere", reasons: found };
  const { captions, judge } = draftCaptions(rc, reel, left, durationS);
  const rec = await recordCatchup(rc.d.db, {
    reel,
    platforms: left.map((p) => ({ platform: p, inboxDraft: p === "tiktok" && plan.platforms.tiktok.plan === "inbox-draft" })),
    captions,
    media: { existingId: m.id },
    now: rc.now,
    timeZone: rc.timeZone,
  });
  return outcomeOf(rec, rc, captions, found, judge, left);
}

async function processReel(rc: RunCtx, plan: ReelPlan, platforms: CatchupTarget[]): Promise<ReelOutcome> {
  const { d, runner } = rc;
  const reel = plan.reel as OwnReel;
  if (!reel.mediaUrl) return { kind: "failed", reason: "no file from Instagram", needsFile: true };
  // The 2026-12-01 rule: only ORIGINAL_SOUND reels are downloaded, unless the creator turned the music flag on.
  if (plan.file !== "fetchable" && !(plan.file === "music-url" && rc.ctx.musicInbox)) return { kind: "failed", reason: "not downloaded: music reel (settings.ig_catchup_music_inbox is off)", needsFile: true };
  const download = d.download ?? ((url: string, to: string) => downloadMediaUrl(url, to, { fetch: d.fetch ?? ((u, i) => fetch(u, i)) }));
  const tmp = (d.tmpDir ?? (() => mkdtempSync(join(tmpdir(), "autopilot-igc-"))))();
  try {
    const raw = join(tmp, "raw");
    const out = join(tmp, "clean.mp4");
    try {
      await download(reel.mediaUrl, raw);
    } catch (err) {
      const refused = err instanceof DownloadRefusedError;
      return { kind: "failed", reason: `download ${refused ? "refused" : "unknown (timeout or network)"}: ${(err as Error)?.message ?? "error"}`.slice(0, 160), needsFile: false };
    }
    // Strip ALL metadata (one remux, under the process-wide ffmpeg gate, behind uploads), then the single re-check.
    const stripped = await withFfmpeg("background", () => runner.strip(raw, out, { timeoutMs: d.ffmpegTimeoutMs }));
    rmSync(raw, { force: true });
    const clean = await runner.probeClean(out);
    if (clean.locationKeys.length || clean.deviceKeys.length) return { kind: "failed", reason: LOCATION_SURVIVED, needsFile: true };
    if (stripped.durationS != null) checkRemuxDuration(stripped.durationS, clean.probe.durationS);
    const durationS = clean.probe.durationS;
    const hash = await sha256File(out);
    if ((await d.db.query(`select 1 from media where content_hash = $1`, [hash])).rows.length) return { kind: "skipped", reason: "this exact file is already in the library" };
    const jpg = join(tmp, "poster.jpg");
    const pf = await withFfmpeg("background", () => runner.posterAndFingerprint(out, jpg, durationS)).catch(() => ({ posterOk: false, fingerprint: null as string | null }));

    // "Already there?" with the file in hand: YouTube by length (±1 s, ±10 days), every platform by fingerprint.
    const sourcePath = `ig-catchup-${reel.timestamp.slice(0, 10)}-${reel.id}.mp4`;
    const found: Partial<Record<CatchupTarget, { plan: "posted" | "check"; reason: string }>> = {};
    if (platforms.includes("youtube")) {
      const v = verdictElsewhere(asSource(reel), rc.ctx.youtube, { prefixOf: captionPrefix, coverageFrom: rc.ctx.youtubeCoverage, durationS });
      if (v.verdict !== "missing") found.youtube = { plan: v.verdict === "posted" ? "posted" : "check", reason: v.reason };
    }
    const fp = await fingerprintVerdicts(d.db, { fingerprint: pf.fingerprint, durationS, sourcePath, platforms: platforms.filter((p) => !found[p]), now: rc.now });
    Object.assign(found, fp);
    const left = platforms.filter((p) => !found[p]);
    if (left.length === 0) return { kind: "elsewhere", reasons: found };

    const { topic, captions, judge } = draftCaptions(rc, reel, left, durationS);

    // Upload the clean file + poster (idempotent keys), then the one transaction.
    const r2Key = `library/${hash}.mp4`;
    await d.storage!.upload(r2Key, out, "video/mp4");
    let posterKey: string | null = `posters/${hash}.jpg`;
    try {
      if (!pf.posterOk) throw new Error("no poster frame");
      await d.storage!.upload(posterKey, jpg, "image/jpeg");
    } catch {
      posterKey = null;
    }
    const { videoType } = guessCatchupVideoType(reel.caption);
    const rec = await recordCatchup(d.db, {
      reel,
      platforms: left.map((p) => ({ platform: p, inboxDraft: p === "tiktok" && plan.platforms.tiktok.plan === "inbox-draft" })),
      captions,
      media: {
        contentHash: hash,
        r2Key,
        posterKey,
        sourcePath,
        durationS,
        width: clean.probe.width,
        height: clean.probe.height,
        capturedAt: stripped.capturedAt ?? reel.timestamp,
        qa: pendingQaResult(clean.probe),
        pillar: guessPillar(reel.caption),
        videoType,
        topic,
        fingerprint: pf.fingerprint,
      },
      now: rc.now,
      timeZone: rc.timeZone,
    });
    return outcomeOf(rec, rc, captions, found, judge, left);
  } catch (err) {
    const reason = err instanceof FixError ? err.message : `processing failed (${(err as Error)?.name ?? "error"})`;
    return { kind: "failed", reason: reason.slice(0, 160), needsFile: err instanceof FixError && /Location/.test(err.message) };
  } finally {
    rmSync(tmp, { recursive: true, force: true }); // the temp dir only: raw download, clean file, poster
  }
}

// ---- The run ---------------------------------------------------------------------------------------------------------

/** Plan (read-only) or apply (download, ingest, draft). Never posts, never approves. */
export async function runIgCatchup(d: IgCatchupDeps, o: IgCatchupOptions): Promise<IgCatchupResult> {
  const log = d.log ?? ((l: string) => console.log(l));
  const now = d.now?.() ?? new Date();
  const res = result(o.mode);
  if (!d.timeZone) return { ...res, refused: "no-tz" };
  if (!d.instagram) return { ...res, refused: "no-instagram" };
  if (o.mode === "apply") {
    if (!(await probeFlagOk(d.db))) return { ...res, refused: "no-probe-flag" };
    if (o.auto && !(await autoOn(d.db))) return { ...res, refused: "auto-off" };
    if (!d.storage) return { ...res, refused: "no-storage" };
    if (!(await (d.hasFfmpeg ?? (() => hasBinary("ffmpeg")))())) return { ...res, refused: "no-ffmpeg" };
  }
  // One run at a time (worker + CLI): a session lock on its own connection, released at the end.
  const lockConn = o.mode === "apply" ? await d.db.connect() : null;
  try {
    if (lockConn) {
      const got = (await lockConn.query(`select pg_try_advisory_lock($1) as ok`, [IG_CATCHUP_LOCK_KEY])).rows[0]?.ok === true;
      if (!got) return { ...res, refused: "busy" };
    }
    return await runLocked(d, o, res, now, log);
  } finally {
    if (lockConn) {
      await lockConn.query(`select pg_advisory_unlock($1)`, [IG_CATCHUP_LOCK_KEY]).catch(() => {});
      lockConn.release();
    }
  }
}

async function runLocked(d: IgCatchupDeps, o: IgCatchupOptions, res: IgCatchupResult, now: Date, log: (l: string) => void): Promise<IgCatchupResult> {
  const timeZone = d.timeZone!;
  const fetchImpl: FetchLike = d.fetch ?? ((u, i) => fetch(u, i));
  const state = ((await getSetting<CatchupState>(d.db, STATE_KEY)) ?? {}) as CatchupState;
  const floor = now.getTime() - IG_CATCHUP_LOOKBACK_DAYS * DAY_MS;
  const sinceMs = o.since ? o.since.getTime() : o.auto && state.through ? Math.max(floor, Date.parse(state.through) - OVERLAP_DAYS * DAY_MS) : floor;
  res.since = new Date(sinceMs).toISOString();

  const listing = await listOwnReels({ ...d.instagram!, fetch: fetchImpl, since: new Date(sinceMs) });
  res.listing = { requests: listing.requests, stoppedBy: listing.stoppedBy, error: listing.error, audioField: listing.audioField };
  if (listing.stoppedBy) res.notes.push(`instagram listing stopped early (${listing.stoppedBy}: ${listing.error ?? ""}); older reels wait for the next run`);
  if (!listing.audioField) res.notes.push("Instagram did not accept media_audio_type: every reel with a file is treated as music (not downloaded unless the music flag is on; never YouTube)");
  const ctx = await loadContext(d, fetchImpl);
  res.notes.push(...ctx.notes);
  const blocklist = d.blocklist ?? blocklistFromEnv();
  const isPlaceFree = placeFree(blocklist);
  const plans = classifyAll(listing.reels, ctx, now);
  const failures: Record<string, number> = { ...(state.failures ?? {}) };
  const needsFileIds: Record<string, string> = { ...(state.needsFileIds ?? {}) };
  // Never downloaded again (bounded): a reel whose Instagram file a run found unusable (location survived, no file,
  // music), or whose download failed in MAX_FAILED_RUNS runs, goes to "Needs your file". A clip already made is not affected.
  for (const p of plans) {
    if (p.mediaId || !draftPlatforms(p).length) continue;
    const why = needsFileIds[p.reel.id] ?? ((failures[p.reel.id] ?? 0) >= MAX_FAILED_RUNS ? `download failed in ${MAX_FAILED_RUNS} runs` : null);
    if (!why) continue;
    for (const t of draftPlatforms(p)) p.platforms[t] = { plan: "needs-file", reason: why };
    p.cls = classOf(p.file, p.platforms);
  }
  holdSeriesGaps(plans);
  const rows: CatchupRow[] = plans.map((plan) => ({ plan, topic: catchupTopic(plan.reel.caption, isPlaceFree), at: {}, outcome: "none", note: "" }));

  if (o.mode === "plan") {
    const planner = await loadPlanner(d.db, now, timeZone);
    for (const row of rows) {
      const ps = draftPlatforms(row.plan);
      if (!ps.length) continue;
      row.outcome = "planned";
      for (const p of ps) {
        const at = planner.pick(p, { inboxDraft: row.plan.platforms[p].plan === "inbox-draft" });
        if (at) row.at[p] = at;
      }
      row.note = "length and fingerprint are checked at apply";
    }
  } else {
    const max = Math.max(0, o.max ?? APPLY_MAX_DEFAULT);
    const recentRows = (await d.db.query(`select platform, caption from batch_items where platform in ('youtube','tiktok') and caption <> '' and created_at >= $1::timestamptz order by created_at desc limit 400`, [new Date(now.getTime() - 30 * DAY_MS).toISOString()])).rows as Array<{ platform: CatchupTarget; caption: string }>;
    const recent: Record<CatchupTarget, string[]> = { youtube: recentRows.filter((r) => r.platform === "youtube").map((r) => r.caption), tiktok: recentRows.filter((r) => r.platform === "tiktok").map((r) => r.caption) };
    const rc: RunCtx = { d, now, timeZone, runner: d.runner ?? ffmpegIngestRunner, isPlaceFree, blocklist, recent, ctx, log };
    /** Series held at runtime: platform → series key → the day that couldn't be drafted. */
    const held: Record<CatchupTarget, Map<string, number>> = { youtube: new Map(), tiktok: new Map() };
    for (const row of rows) {
      const plan = row.plan;
      for (const t of draftPlatforms(plan)) {
        const h = plan.series ? held[t].get(plan.series.key) : undefined;
        if (h !== undefined && h < plan.series!.day) plan.platforms[t] = { plan: "hold", reason: `waits for Day ${h} on ${t}` };
      }
      plan.cls = classOf(plan.file, plan.platforms);
      const ps = draftPlatforms(plan);
      if (!ps.length) continue;
      // An earlier run's clip (no download, not counted against --max); else a fresh download, at most `max` per run.
      const existing = !!plan.mediaId;
      if (!existing && res.processed >= max) {
        row.outcome = "not-reached";
        res.notReached++;
        for (const t of ps) if (plan.series && !held[t].has(plan.series.key)) held[t].set(plan.series.key, plan.series.day);
        continue;
      }
      if (!existing) res.processed++;
      const out = existing ? await draftExisting(rc, plan, ps) : await processReel(rc, plan, ps);
      const stop = (t: CatchupTarget) => {
        if (plan.series && !held[t].has(plan.series.key)) held[t].set(plan.series.key, plan.series.day);
      };
      if (out.kind === "drafted") {
        row.outcome = "drafted";
        row.at = out.at;
        row.judge = out.judge;
        delete failures[plan.reel.id];
        for (const t of ps) {
          if (out.at[t]) continue;
          const why = out.elsewhere[t];
          if (why) plan.platforms[t] = { plan: why.startsWith("posted") ? "posted" : "check", reason: why.replace(/^(posted|check): /, "") };
          else plan.platforms[t] = { plan: "failed", reason: "no free slot in the next 180 days" };
          if (plan.platforms[t].plan !== "posted") stop(t);
        }
        res.drafts += Object.keys(out.at).length;
        if (Object.keys(out.at).length) res.draftedReels++;
        row.note = Object.keys(out.at).length ? "drafted: approve on the phone" : "";
      } else if (out.kind === "elsewhere") {
        row.outcome = "elsewhere";
        delete failures[plan.reel.id];
        for (const [t, v] of Object.entries(out.reasons)) {
          plan.platforms[t as CatchupTarget] = { plan: v!.plan, reason: v!.reason };
          if (v!.plan !== "posted") stop(t as CatchupTarget);
        }
        row.note = "nothing drafted: it is already there";
      } else if (out.kind === "skipped") {
        row.outcome = "none";
        for (const t of ps) plan.platforms[t] = { plan: "skip", reason: out.reason };
        row.note = out.reason;
      } else {
        // needs-file is handled (listed, never downloaded again); a plain failure is retried next run (bounded).
        row.outcome = out.needsFile ? "needs-file" : "failed";
        res.failed++;
        for (const t of ps) {
          plan.platforms[t] = { plan: out.needsFile ? "needs-file" : "failed", reason: out.reason };
          stop(t);
        }
        if (out.needsFile) {
          needsFileIds[plan.reel.id] = out.reason;
          delete failures[plan.reel.id];
        } else failures[plan.reel.id] = (failures[plan.reel.id] ?? 0) + 1;
        row.note = out.reason;
        log(`[ig-catchup] ${plan.reel.id}: ${out.reason}`);
      }
      plan.cls = classOf(plan.file, plan.platforms);
    }
  }

  for (const row of rows) res.counts[row.plan.cls]++;
  // The download links leave memory with this run: never returned, stored, logged or printed.
  for (const r of listing.reels) r.mediaUrl = null;
  res.rows = rows;
  res.needsFile = rows
    .filter((r) => r.plan.cls === "no-file" || CATCHUP_TARGETS.some((t) => r.plan.platforms[t].plan === "needs-file"))
    .map((r) => ({
      permalink: r.plan.reel.permalink,
      date: localDate(new Date(r.plan.reel.timestamp), timeZone),
      captionStart: (r.topic ?? "").slice(0, 50),
      why: CATCHUP_TARGETS.map((t) => r.plan.platforms[t]).find((x) => x.plan === "needs-file")?.reason ?? "no file",
    }));

  if (o.mode === "apply") {
    const through = nextThrough({ prev: state.through, since: sinceMs, floor, now, stoppedEarly: !!listing.stoppedBy, rows });
    if (sinceMs > (state.through ? Math.max(Date.parse(state.through), floor) : floor)) res.notes.push("the daily watermark was not moved: --since left a gap before the reels this run read");
    const next: CatchupState = { lastRunAt: now.toISOString(), ...(through ? { through } : {}), failures, needsFileIds, needsFile: res.needsFile.slice(0, 200), counts: res.counts };
    await setSetting(d.db, STATE_KEY, next);
  }
  return res;
}

/**
 * The daily run's watermark: every reel up to `through` is handled (drafted, already there, skipped, check, needs your
 * file). It only moves over a range this run read without a gap: from `since`, which must reach back to the previous
 * watermark (or the 120-day floor when there is none / it is older). Then it stops just before the first reel that is
 * still open (failed, not reached, a series episode waiting) or, with none open, at this run's start. A listing that
 * stopped early, or a `--since` that leaves a gap, keeps the previous watermark.
 */
export function nextThrough(x: { prev: string | undefined; since: number; floor: number; now: Date; stoppedEarly: boolean; rows: readonly CatchupRow[] }): string | undefined {
  const boundary = x.prev ? Math.max(Date.parse(x.prev), x.floor) : x.floor;
  if (x.stoppedEarly || x.since > boundary) return x.prev;
  const open = [...x.rows]
    .sort((a, b) => Date.parse(a.plan.reel.timestamp) - Date.parse(b.plan.reel.timestamp))
    .find((r) => r.outcome === "failed" || r.outcome === "not-reached" || CATCHUP_TARGETS.some((t) => r.plan.platforms[t].plan === "hold"));
  return open ? new Date(Date.parse(open.plan.reel.timestamp) - 1).toISOString() : x.now.toISOString();
}

// ---- Output ----------------------------------------------------------------------------------------------------------

const PLAN_WORD: Record<string, string> = {
  draft: "draft",
  "inbox-draft": "inbox draft",
  posted: "already there",
  check: "CHECK",
  "needs-file": "needs your file",
  skip: "skip",
  hold: "waits",
  failed: "failed",
};

/** The table a human reads (VPS terminal; paste-safe: no zone name, no file URL, captions place-linted). */
export function formatCatchup(r: IgCatchupResult, timeZone: string | undefined): string[] {
  const L: string[] = [];
  if (r.refused) return [`ig-catchup ${r.mode}: ${REFUSED[r.refused]}`];
  const when = (iso?: string) => (iso && timeZone ? `${localDate(new Date(iso), timeZone).slice(5)} ${localClock12(new Date(iso), timeZone)}` : "");
  const c = r.counts;
  const head =
    r.mode === "plan"
      ? `ig-catchup plan (read-only): ${r.rows.length} reels since ${r.since?.slice(0, 10)} · fetchable ${c.fetchable} · music ${c["music-url"]} · needs your file ${c["no-file"]} · already elsewhere ${c["already-elsewhere"]} · check ${c.check} · skip ${c.skip}`
      : `ig-catchup apply: ${r.drafts} drafts from ${r.draftedReels} reels (all DRAFTS: approve on the phone) · processed ${r.processed} · failed ${r.failed} · not reached ${r.notReached}${r.notReached ? " (run again)" : ""} · needs your file ${r.needsFile.length} · check ${c.check}`;
  L.push(head);
  for (const n of r.notes) L.push(`  note: ${n}`);
  L.push("");
  L.push("IG date    | class             | YouTube                 | TikTok                  | topic");
  for (const row of r.rows) {
    const p = row.plan;
    if (p.cls === "skip" && p.reason === "caught up earlier") continue;
    const cell = (t: CatchupTarget) => {
      const x = p.platforms[t];
      return `${PLAN_WORD[x.plan] ?? x.plan}${row.at[t] ? ` ${when(row.at[t])}` : ""}`.padEnd(23).slice(0, 23);
    };
    L.push(`${p.reel.timestamp.slice(0, 10)} | ${p.cls.padEnd(17)} | ${cell("youtube")} | ${cell("tiktok")} | ${(row.topic ?? "(no place-free first line)").slice(0, 40)}${p.reason ? ` · ${p.reason}` : ""}`);
  }
  const checks = r.rows.filter((row) => CATCHUP_TARGETS.some((t) => row.plan.platforms[t].plan === "check"));
  if (checks.length) {
    L.push("", "Check by hand (could already be there; never drafted automatically):");
    for (const row of checks) {
      const why = CATCHUP_TARGETS.filter((t) => row.plan.platforms[t].plan === "check").map((t) => `${t}: ${row.plan.platforms[t].reason}`).join("; ");
      L.push(`- ${row.plan.reel.timestamp.slice(0, 10)} ${row.plan.reel.permalink} · ${why}`);
    }
  }
  if (r.needsFile.length) {
    L.push("", "Needs your file (Instagram gives no download: upload your own export, then Add to calendar):");
    for (const n of r.needsFile) L.push(`- ${n.date} ${n.permalink} · ${n.captionStart || "(no place-free first line)"} · ${n.why}`);
  }
  return L;
}

// ---- Daily job -------------------------------------------------------------------------------------------------------

export const IG_CATCHUP_NO_TZ_LINE = "[ig-catchup] TZ_CREATOR not set: the daily catch-up is not scheduled";

/** pg-boss 10 schedule options this job uses (a run of 10 downloads can outlast the default 15 min expiry). */
export interface IgCatchupBoss extends Omit<CronBoss, "schedule"> {
  schedule(name: string, cron: string, data?: object, options?: { tz?: string; expireInSeconds?: number; retryLimit?: number }): Promise<unknown>;
}

/** Daily 04:10 creator-local. Off unless settings.ig_catchup_auto = true AND settings.ig_catchup_probe_ok = true. */
export async function registerIgCatchupJob(boss: IgCatchupBoss, deps: IgCatchupDeps): Promise<boolean> {
  const log = deps.log ?? ((l: string) => console.log(l));
  if (!deps.timeZone) {
    log(IG_CATCHUP_NO_TZ_LINE);
    return false;
  }
  await boss.createQueue(QUEUES.igCatchup);
  await boss.work(QUEUES.igCatchup, async () => {
    const r = await runIgCatchup(deps, { mode: "apply", auto: true, max: DAILY_MAX });
    log(r.refused ? `[ig-catchup] ${REFUSED[r.refused]}` : `[ig-catchup] ${r.drafts} drafts from ${r.draftedReels} reels · processed ${r.processed} · failed ${r.failed} · not reached ${r.notReached} · needs your file ${r.needsFile.length} · check ${r.counts.check}`);
    return { refused: r.refused, drafts: r.drafts, draftedReels: r.draftedReels, processed: r.processed, failed: r.failed, notReached: r.notReached, needsFile: r.needsFile.length, check: r.counts.check };
  });
  // No automatic retry: a failed day is picked up by the next day's run (the watermark only moves past handled reels).
  await boss.schedule(QUEUES.igCatchup, IG_CATCHUP_CRON, {}, { tz: deps.timeZone, expireInSeconds: 60 * 60, retryLimit: 0 });
  return true;
}
