import {
  isLifecycle,
  isLockedLifecycle,
  knownIdsWindow,
  videoUseMessage,
  runOutboxTick,
  sanitizeForLog,
  type AlertSink,
  type OutboxAlert,
  type OutboxPost,
  type OutboxStore,
  type Platform,
  type PlatformAdapter,
  type PublishResult,
  type RetryPolicy,
  type TickResult,
} from "@autopilot/core";
import { buildAdapters, type AdapterCredentials } from "@autopilot/adapters";
import { loadCadence, recentVideoUse } from "@autopilot/db";
import { igTrialDefault } from "./trial-reels.js";
import { blocklistFromEnv, lintText } from "@autopilot/research";

/** Only what the store needs from pg.Pool, so tests pass a recording fake (same pattern as db/settings.ts). */
export interface OutboxPool {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
  /**
   * One dedicated connection (pg.Pool has it; most fakes don't). Used only for the tick's session
   * advisory lock, which must be taken and released on the same connection. `release(err)` makes pg
   * destroy the connection instead of returning it to the pool.
   */
  connect?(): Promise<{ query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>; release(err?: Error | boolean): void }>;
}

/**
 * Session advisory-lock key for the outbox tick (F13 T2, OQ1): one tick at a time across every worker
 * process on this database. 0x0f130002 ("F13 T2"). Other advisory locks in the repo: apps/web/lib/handoff
 * uses pg_advisory_xact_lock(hashtext('autopilot:handoff:snapchat-skip')) = 632214110, a different key
 * in the same single-bigint keyspace. Pick a new constant for any new lock; never reuse this one.
 */
export const OUTBOX_LOCK_KEY = 0x0f130002;
export const OUTBOX_TICK_BUSY_LOG = "[outbox] tick already running; skipped";
export const OUTBOX_NO_CONNECT_LOG = "[outbox] pool has no connect(); tick lock disabled";
let warnedNoConnect = false;

const zeroResult = (dryRun: boolean): TickResult => ({ considered: 0, published: 0, queued: 0, failed: 0, unknown: 0, recovered: 0, skipped: 0, missed: 0, dryRun, alerts: [] });

export interface OutboxConfig {
  /** Platform credentials; only configured platforms get an adapter (see credentialsFromEnv). */
  credentials?: AdapterCredentials;
  publicMediaBase: string;
  dryRun: boolean;
  /** TZ_CREATOR. Required for a live run; a dry run without it falls back to UTC day boundaries and says so. */
  timeZone?: string;
  policy?: RetryPolicy;
  alerts?: AlertSink;
  log?: (line: string) => void;
  /** PRIVACY_BLOCKLIST terms for the publish-time privacy lint (default: blocklistFromEnv()). */
  blocklist?: string[];
  /** Injected clock (tests); passed through to the engine. */
  now?: () => Date;
}

interface Row {
  id: string;
  idempotency_key: string;
  media_id: string;
  platform: Platform;
  caption: string;
  title: string | null;
  /** `regular` = he chose a regular reel in Review: the Settings default leaves it alone. */
  trial: { tiktokDraft?: boolean; regular?: boolean; only?: boolean; graduationStrategy?: "MANUAL" | "SS_PERFORMANCE"; graduation_strategy?: "MANUAL" | "SS_PERFORMANCE" } | null;
  scheduled_for: string | Date;
  status: OutboxPost["status"];
  attempts: number;
  next_attempt_at: string | Date | null;
  last_error: string | null;
  platform_post_id: string | null;
  platform_post_url: string | null;
  updated_at: string | Date;
  /** As text: a JS Date would drop the microseconds, and claim compares it exactly. */
  approved_at?: string | null;
  r2_key: string | null;
  /** 0019 lifecycle of the clip (absent in fakes / before the migration). */
  role?: string | null;
  lifecycle?: string | null;
  /** F33: set = a style example (another creator's video): its post is held, never claimed. */
  example_for?: string | null;
  /** F29: Studio cover frame (media_edits.params.coverS) of the clip, seconds. */
  cover_s?: string | number | null;
}

const iso = (v: string | Date | null | undefined): string | undefined => (v == null ? undefined : new Date(v).toISOString());

const SELECT = `select bi.id, bi.idempotency_key, bi.media_id, bi.platform, bi.caption, bi.title, bi.trial, bi.scheduled_for, bi.status,
  bi.attempts, bi.next_attempt_at, bi.last_error, bi.platform_post_id, bi.platform_post_url, bi.updated_at, bi.approved_at::text as approved_at, m.r2_key,
  m.role, m.lifecycle, m.example_for,
  (select (e.params->>'coverS')::numeric from media_edits e
    where e.result_media_id = m.id and jsonb_typeof(e.params) = 'object' and e.params->>'coverS' ~ '^[0-9]+(\\.[0-9]+)?$'
    order by e.requested_at desc limit 1) as cover_s
  from batch_items bi join media m on m.id = bi.media_id`;

/**
 * OutboxStore over batch_items. Rules the SQL enforces:
 *  - listDue() only returns items with approved_at set whose batch has status 'approved';
 *  - claim() is a conditional update (status in approved/queued), so two ticks can't both fire a row, and only
 *    under the approval listDue read: a post changed and approved again meanwhile waits for the next tick;
 *  - every status write bumps updated_at, which is how a crashed "publishing" row gets noticed;
 *  - alerts are unique per (kind, item), so recordAlert() reports whether the alert is new;
 *  - (F7 A11) an item whose media has no r2_key (no clean file) is never fired: listDue excludes it in
 *    SQL, and the mapping drops such a row with a log line as a second guard, instead of publishing
 *    the bare PUBLIC_MEDIA_BASE URL. A stale "publishing" row still maps (recovery only looks it up);
 *  - (F7 B2/B3) last_error and alert messages are written through sanitizeForLog.
 */
export class PgOutboxStore implements OutboxStore {
  constructor(
    private readonly pool: OutboxPool,
    private readonly publicMediaBase: string,
    private readonly log: (line: string) => void = (line) => console.log(line),
    /** TZ_CREATOR, for the day named in a duplicate-held alert. */
    private readonly timeZone: string = "UTC",
  ) {}

  /** Null when the row has no media file to send (A11): such a row must never reach an adapter. */
  toDuePost(r: Row): OutboxPost | null {
    if (!r.r2_key) {
      this.log(`[outbox] skipping item ${r.id}: its media has no clean file (r2_key is null); not fired`);
      return null;
    }
    return this.toPost(r);
  }

  private toPost(r: Row): OutboxPost {
    return {
      id: r.id,
      idempotencyKey: r.idempotency_key,
      platform: r.platform,
      mediaUrl: `${this.publicMediaBase}/${r.r2_key ?? ""}`,
      caption: r.caption,
      title: r.title ?? undefined,
      scheduledFor: iso(r.scheduled_for)!,
      status: r.status,
      attempts: r.attempts,
      nextAttemptAt: iso(r.next_attempt_at),
      updatedAt: iso(r.updated_at),
      lastError: r.last_error ?? undefined,
      platformPostId: r.platform_post_id ?? undefined,
      platformPostUrl: r.platform_post_url ?? undefined,
      mediaId: r.media_id,
      tiktokDraft: r.trial?.tiktokDraft === true,
      coverS: r.cover_s != null && Number.isFinite(Number(r.cover_s)) ? Number(r.cover_s) : undefined,
      trial: r.platform === "instagram" && (r.trial?.graduationStrategy ?? r.trial?.graduation_strategy) ? { graduationStrategy: (r.trial.graduationStrategy ?? r.trial.graduation_strategy)!, ...(r.trial.only === true ? { only: true } : {}) } : undefined,
    };
  }

  /** 0019: due posts whose clip is locked (raw / posted / used / archived) → the hold reason. Refilled by listDue. */
  private readonly lockedClip = new Map<string, string>();

  /** F20-F: post ids that got the Settings default trial this tick; markPublished records it so analytics sees a trial. */
  private readonly defaultTrial = new Map<string, "MANUAL">();

  /**
   * approved_at of the due posts, as listDue read it. Editing, moving and rescheduling all rewrite it, so an unchanged
   * stamp means the caption and time in hand are still the ones he approved. Refilled by listDue.
   */
  private readonly approvedAt = new Map<string, string>();

  async listDue(now: Date): Promise<OutboxPost[]> {
    const dflt = await igTrialDefault(this.pool).catch(() => null); // read per tick, not at startup; a read failure = plain reels
    const { rows } = await this.pool.query(
      // Approval gate (F2): only items stamped approved, in a batch that is itself approved, ever fire.
      `${SELECT} join batches b on b.id = bi.batch_id
       where b.status = 'approved' and bi.approved_at is not null and m.r2_key is not null
         and (bi.status = 'approved' or (bi.status = 'queued' and (bi.next_attempt_at is null or bi.next_attempt_at <= $1)))
       order by bi.scheduled_for asc`,
      [now.toISOString()],
    );
    this.approvedAt.clear();
    for (const r of rows as Row[]) if (r.approved_at) this.approvedAt.set(r.id, r.approved_at);
    const posts = (rows as Row[]).map((r) => this.toDuePost(r)).filter((p): p is OutboxPost => p !== null);
    // Lifecycle (0019), belt and braces: the database never lets a pending post exist for a posted / used / archived
    // clip or a raw take, so this only fires after a hand edit; duplicateHold then holds the post with an alert.
    this.lockedClip.clear();
    // F33: a style example (another creator's video, marked before migration 0023 rejected its posts, or by hand) is
    // held like a locked clip: the 0023 guard would refuse the claim and abort the whole tick.
    for (const r of rows as Row[]) {
      if (r.example_for) this.lockedClip.set(r.id, "this clip is a style example (another creator's video), so it is never posted");
      else if (r.role && r.role !== "final") this.lockedClip.set(r.id, "this clip is a raw take, so it isn't posted as is");
      else if (r.lifecycle && isLifecycle(r.lifecycle) && isLockedLifecycle(r.lifecycle)) this.lockedClip.set(r.id, `this clip is filed as ${r.lifecycle}, so it isn't posted again`);
    }
    if (dflt) {
      for (const p of posts) {
        const own = (rows as Row[]).find((r) => r.id === p.id)?.trial;
        if (p.platform === "instagram" && !p.trial && own == null) {
          p.trial = { graduationStrategy: dflt };
          this.defaultTrial.set(p.id, dflt);
          this.log(`[outbox] item ${p.id}: instagram trial reel (Settings default, ${dflt}); a refusal falls back to a regular reel`);
        }
      }
    }
    return posts;
  }

  async listStale(before: Date): Promise<OutboxPost[]> {
    const { rows } = await this.pool.query(`${SELECT} where bi.status = 'publishing' and bi.updated_at < $1 order by bi.updated_at asc`, [before.toISOString()]);
    return (rows as Row[]).map((r) => this.toPost(r));
  }

  async claim(postId: string, now: Date): Promise<boolean> {
    // F20-F + audit #4: the Settings default trial is written onto the row at claim time (only when the row has no
    // trial of its own), so a retry or a stale-row recovery after a crash still knows this post went out as a trial
    // (no migration: `trial` is the existing jsonb column; markPublished merges fellBack/flags into it later).
    const dflt = this.defaultTrial.get(postId);
    const { rows } = await this.pool.query(
      `update batch_items set status = 'publishing', next_attempt_at = null, updated_at = $2,
         trial = case when trial is null and $3::jsonb is not null then $3::jsonb else trial end
       where id = $1 and status in ('approved', 'queued') and approved_at = $4::timestamptz returning id`,
      // No stamp = null, which equals nothing: refused.
      [postId, now.toISOString(), dflt ? JSON.stringify({ graduationStrategy: dflt }) : null, this.approvedAt.get(postId) ?? null],
    );
    return rows.length === 1;
  }

  /** Audit #1b: platform ids already stored on OTHER rows of this platform near the post (engine → findExisting excludeIds). */
  async knownPlatformPostIds(post: OutboxPost): Promise<Set<string>> {
    const at = Date.parse(post.scheduledFor);
    const w = knownIdsWindow(post.platform);
    const { rows } = await this.pool.query(
      `select distinct platform_post_id from batch_items
       where platform = $1 and id <> $2 and platform_post_id is not null and scheduled_for between $3::timestamptz and $4::timestamptz`,
      [post.platform, post.id, new Date(at - w.beforeMs).toISOString(), new Date(at + w.afterMs).toISOString()],
    );
    return new Set((rows as Array<{ platform_post_id: string }>).map((r) => String(r.platform_post_id)));
  }

  /**
   * F26 A pre-publish duplicate hold: the same video (this clip, its lineage without new edits, a fingerprint or name
   * match) already went out on this platform within 90 days → the reason ("This video was already posted on Instagram
   * on Fri Nov 20"). Only what went out counts here (published / publishing / unknown / rejected as already posted), so
   * two approved copies never hold each other: the first goes, the second is held. A post without a media id is held.
   */
  async duplicateHold(post: OutboxPost, now: Date): Promise<string | null> {
    if (!post.mediaId) return "the post has no media id, so the duplicate check can't run";
    const locked = this.lockedClip.get(post.id);
    if (locked) return locked;
    const use = await recentVideoUse(this.pool, { mediaId: post.mediaId, platform: post.platform, at: post.scheduledFor, now, excludeItemId: post.id, wentOutOnly: true });
    return use.level === "block" ? videoUseMessage(use, this.timeZone) : null;
  }

  async markPublished(postId: string, result: PublishResult, attempts: number, now: Date): Promise<void> {
    // trial.fellBack=true is what packages/analytics reads to tell a real trial from a fallback reel.
    const patch: Record<string, unknown> = {};
    const dflt = this.defaultTrial.get(postId);
    this.defaultTrial.delete(postId);
    if (dflt) patch.graduationStrategy = dflt;
    if (result.trialFellBack) patch.fellBack = true;
    if (result.flags?.length) patch.flags = result.flags;
    await this.pool.query(
      `update batch_items set status = 'published', platform_post_id = $2, platform_post_url = $3, attempts = $4, next_attempt_at = null, last_error = null, updated_at = $5,
         trial = case when $6::jsonb = '{}'::jsonb then trial else coalesce(trial, '{}'::jsonb) || $6::jsonb end
       where id = $1`,
      [postId, result.platformPostId, result.platformPostUrl ?? null, attempts, now.toISOString(), JSON.stringify(patch)],
    );
  }

  async markQueued(postId: string, attempts: number, nextAttemptAt: string, error: string, now: Date): Promise<void> {
    await this.pool.query(`update batch_items set status = 'queued', attempts = $2, next_attempt_at = $3, last_error = $4, updated_at = $5 where id = $1`, [
      postId,
      attempts,
      nextAttemptAt,
      sanitizeForLog(error),
      now.toISOString(),
    ]);
  }

  async markFailed(postId: string, attempts: number, error: string, now: Date): Promise<void> {
    await this.pool.query(`update batch_items set status = 'failed', attempts = $2, next_attempt_at = null, last_error = $3, updated_at = $4 where id = $1`, [postId, attempts, sanitizeForLog(error), now.toISOString()]);
  }

  async markUnknown(postId: string, attempts: number, error: string, now: Date): Promise<void> {
    await this.pool.query(`update batch_items set status = 'unknown', attempts = $2, next_attempt_at = null, last_error = $3, updated_at = $4 where id = $1`, [postId, attempts, sanitizeForLog(error), now.toISOString()]);
  }

  async countSentOn(platform: Platform, localDay: string, timeZone: string): Promise<number> {
    // Postgres resolves the creator's calendar day from the IANA zone passed in (never stored).
    const { rows } = await this.pool.query(
      `select count(*)::int as n from batch_items
       where platform = $1 and status in ('published', 'publishing', 'unknown') and (scheduled_for at time zone $3)::date = $2::date`,
      [platform, localDay, timeZone],
    );
    return (rows[0]?.n as number | undefined) ?? 0;
  }

  async heldReason(postId: string): Promise<string | null> {
    const { rows } = await this.pool.query(`select message from alerts where batch_item_id = $1 and kind in ('cap-breach', 'duplicate-held') and message not like '%(settled: the post changed)' order by created_at desc limit 1`, [postId]);
    return (rows[0]?.message as string | undefined) ?? null;
  }

  async recordAlert(alert: OutboxAlert): Promise<boolean> {
    // Audit #2: a missed-slot alert carries the missed time in its message (up to the ")"; the reason after it may change). After a manual Move, a NEW miss (different
    // message) reopens the acknowledged row so the creator hears about it; the same miss, once acknowledged, stays
    // closed; an open one is left alone. Never a DELETE.
    const onConflict =
      alert.kind === "missed-slot"
        ? `on conflict (kind, batch_item_id) do update set acknowledged_at = null, acknowledged_session = null, message = excluded.message,
             created_at = excluded.created_at, pushed_at = null
           where alerts.acknowledged_at is not null and split_part(alerts.message, ')', 1) is distinct from split_part(excluded.message, ')', 1)`
        : alert.kind === "cap-breach" || alert.kind === "duplicate-held"
          ? // He moved the post and it's held again: say so. Acknowledged without a change it stays closed.
            `on conflict (kind, batch_item_id) do update set acknowledged_at = null, acknowledged_session = null, message = excluded.message,
             created_at = excluded.created_at, pushed_at = null
           where alerts.acknowledged_at is not null and alerts.message like '%(settled: the post changed)'`
          : // final-failure / unknown-outcome: raised once per failed send, so after he handled one, another is news.
            `on conflict (kind, batch_item_id) do update set acknowledged_at = null, acknowledged_session = null, message = excluded.message,
             created_at = excluded.created_at, pushed_at = null
           where alerts.acknowledged_at is not null`;
    const { rows } = await this.pool.query(
      `insert into alerts (kind, batch_item_id, platform, message, created_at) values ($1, $2, $3, $4, $5)
       ${onConflict} returning id`,
      [alert.kind, alert.postId, alert.platform, sanitizeForLog(alert.message), alert.at],
    );
    return rows.length === 1;
  }
}

/** Moved to @autopilot/db (the web app needs it too); re-exported so scripts/schedule-batch.ts keeps working. */
export { loadCadence } from "@autopilot/db";

/** Console sink; the alert is already in the alerts table for the dashboard. The alert-push job (F8) pages the phone from that table. */
export const consoleAlertSink: AlertSink = {
  async send(alert) {
    console.log(sanitizeForLog(`[alert] ${alert.kind} ${alert.platform} item ${alert.postId}: ${alert.message}`));
  },
};

/**
 * F7 C5: last-line privacy check on what is about to go public (caption, and the YouTube title).
 * Only the privacy.* error rules apply here: tone/hashtag rules were the skill's and approval's job,
 * and a style nit must not block a scheduled post. Returns the refusal reason, or null.
 */
export function privacyCaptionGuard(blocklist: string[]): (post: OutboxPost) => string | null {
  return (post) => {
    const texts: Array<[string, "caption" | "title"]> = [[post.caption ?? "", "caption"]];
    if (post.title) texts.push([post.title, "title"]);
    const rules = new Set<string>();
    for (const [text, kind] of texts) {
      for (const i of lintText({ text, kind, platform: post.platform, blocklist }).issues) {
        if (i.severity === "error" && i.rule.startsWith("privacy.")) rules.add(i.rule);
      }
    }
    return rules.size ? `caption failed privacy lint: ${[...rules].join(", ")}` : null;
  };
}

/**
 * The media URL (`${PUBLIC_MEDIA_BASE}/${r2_key}`) must still resolve under the base once a client
 * normalises it: same origin, under the base path + "/", no query or fragment. `../`, `%2e%2e` or `\`
 * in r2_key would otherwise point the platform at another object. The reason never names the base or key.
 */
export function mediaUrlGuard(publicMediaBase: string): (post: OutboxPost) => string | null {
  return (post) => {
    const refusal = "media url refused: the clean file's key resolves outside PUBLIC_MEDIA_BASE";
    try {
      const b = new URL(publicMediaBase);
      const t = new URL(post.mediaUrl);
      const prefix = `${b.pathname.replace(/\/+$/, "")}/`;
      if (t.origin !== b.origin || !t.pathname.startsWith(prefix) || t.pathname === prefix || t.search || t.hash) return refusal;
      return null;
    } catch {
      return refusal;
    }
  };
}

/**
 * Is PUBLIC_MEDIA_BASE usable as the root of every media URL? An absolute https URL (http only for
 * localhost / 127.0.0.1, the local stack), with no query, fragment or credentials. Pure.
 */
export function isValidMediaBase(base: string | undefined): boolean {
  if (typeof base !== "string" || base.trim() === "") return false;
  let u: URL;
  try {
    u = new URL(base);
  } catch {
    return false;
  }
  const localHttp = u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1");
  if (u.protocol !== "https:" && !localHttp) return false;
  if (u.search || u.hash || base.includes("?") || base.includes("#")) return false;
  if (u.username || u.password) return false;
  return true;
}

export const CONFIG_ALERT_KIND = "config" as const;
export const MEDIA_BASE_INVALID_LOG = "[outbox] PUBLIC_MEDIA_BASE missing or invalid: tick skipped";
export const MEDIA_BASE_INVALID_MESSAGE =
  "PUBLIC_MEDIA_BASE is not set or is not an absolute https URL. The outbox tick is skipped until it is fixed; nothing was marked failed.";

/**
 * One open 'config' alert per message (same not-exists pattern as raiseMetricsHealthAlert: the
 * unique (kind, batch_item_id) can't dedupe rows with a null item). alerts.platform is NOT NULL, so
 * the source is "all": the whole outbox (every platform) is held. Returns whether a row was inserted.
 */
async function raiseConfigAlert(pool: OutboxPool, message: string, now: Date): Promise<boolean> {
  const { rows } = await pool.query(
    `insert into alerts (kind, batch_item_id, platform, message, created_at)
     select $1, null, 'all', $2, $3
      where not exists (select 1 from alerts where kind = $1 and acknowledged_at is null and message = $2)
     returning id`,
    [CONFIG_ALERT_KIND, message, now.toISOString()],
  );
  return rows.length === 1;
}

/**
 * One outbox tick against Postgres with the real adapters (only those configured). YouTube and TikTok
 * hold their own clock once handed off, so they go out ahead of scheduled_for; Instagram fires at it.
 */
export async function runOutboxOnce(pool: OutboxPool, cfg: OutboxConfig): Promise<TickResult> {
  return runOutboxWith(pool, buildAdapters(cfg.credentials ?? {}), cfg);
}

/** Separated from runOutboxOnce so tests can inject fake adapters instead of hitting real APIs. */
export async function runOutboxWith(pool: OutboxPool, adapters: Partial<Record<Platform, PlatformAdapter>>, cfg: OutboxConfig): Promise<TickResult> {
  const log = cfg.log ?? ((line: string) => console.log(sanitizeForLog(line)));
  if (!cfg.timeZone && !cfg.dryRun) throw new Error("TZ_CREATOR is required for a live outbox run (daily caps are per creator-local day)");
  // Reviewed in run 4 (2026-11-16): outbox tick lock (F13 T2)
  // The lock comes FIRST, before the media-base check: a config-skip tick writes an alert, and the
  // whole tick (including that path) must be serialised the same way, so nothing below ever races a
  // second tick. The TZ check above is a pure throw with no DB effect, so it doesn't need the lock.
  // Dry-run ticks take it too. pg_try_advisory_lock never waits: a busy lock means another tick is
  // running, and this one is skipped (the next cron minute tries again). The lock is the correctness
  // guarantee; the claim() conditional update stays as the per-row guard underneath it.
  if (!pool.connect) {
    if (!warnedNoConnect) {
      warnedNoConnect = true;
      log(OUTBOX_NO_CONNECT_LOG);
    }
    return tickBody(pool, adapters, cfg, log);
  }
  const client = await pool.connect();
  let locked: boolean;
  try {
    locked = (await client.query("select pg_try_advisory_lock($1) as ok", [OUTBOX_LOCK_KEY])).rows[0]?.ok === true;
  } catch (err) {
    client.release(err instanceof Error ? err : true); // unknown lock state: destroy the connection
    throw err;
  }
  if (!locked) {
    client.release();
    log(OUTBOX_TICK_BUSY_LOG);
    return zeroResult(cfg.dryRun);
  }
  try {
    // The tick itself runs on the POOL, not this client: the client only owns the lock.
    return await tickBody(pool, adapters, cfg, log);
  } finally {
    let unlockErr: Error | undefined;
    try {
      await client.query("select pg_advisory_unlock($1)", [OUTBOX_LOCK_KEY]);
    } catch (err) {
      // Destroying the connection ends the session, which drops the session lock with it.
      unlockErr = err instanceof Error ? err : new Error(String(err));
    }
    client.release(unlockErr);
  }
}

async function tickBody(pool: OutboxPool, adapters: Partial<Record<Platform, PlatformAdapter>>, cfg: OutboxConfig, log: (line: string) => void): Promise<TickResult> {
  const timeZone = cfg.timeZone ?? "UTC";
  // A missing/invalid base would make the media guard refuse every due post (→ failed + an alert each).
  // Fail closed with a small blast radius instead: skip the whole tick, touch no batch_items row,
  // and raise one open 'config' alert. Dry run too. The value itself is never logged.
  if (!isValidMediaBase(cfg.publicMediaBase)) {
    log(MEDIA_BASE_INVALID_LOG);
    await raiseConfigAlert(pool, MEDIA_BASE_INVALID_MESSAGE, cfg.now?.() ?? new Date());
    return zeroResult(cfg.dryRun);
  }
  const cadence = await loadCadence(pool);
  const store = new PgOutboxStore(pool, cfg.publicMediaBase, log, timeZone);
  const privacy = privacyCaptionGuard(cfg.blocklist ?? blocklistFromEnv());
  const media = mediaUrlGuard(cfg.publicMediaBase);
  // Both refusals are permanent failures (+ final-failure alert); the adapter is never called.
  const captionGuard = (post: OutboxPost): string | null => media(post) ?? privacy(post);
  return runOutboxTick(store, { adapters, dryRun: cfg.dryRun, policy: cfg.policy, cadence, timeZone, alerts: cfg.alerts ?? consoleAlertSink, log, captionGuard, now: cfg.now });
}
