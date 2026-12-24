// Postgres EngagementStore (F3) over migration 0007. Same discipline as PgOutboxStore: conditional
// claims, every status write bumps updated_at, alerts deduped. Also the extra reads/writes the
// poll/triage/DM jobs need (comments, triage rows, cursors, DM threads + drafts). Nothing here sends.

import {
  ENGAGEMENT_STATUS_KEY,
  normalizeEngagement,
  THREAD_UNREADABLE,
  type EngagementStatus,
  type ActionKind,
  type ActionStatus,
  type EngagementActionRow,
  type EngagementAlert,
  type EngagementLimits,
  type EngagementPlatform,
  type EngagementSettings,
  type EngagementStore,
  type DmThreadInput,
  type InboundComment,
  type LimitCounts,
  type PingState,
  type PromoAccount,
  type TriageContext,
  type TriageResult,
} from "@autopilot/engagement";
import { getSetting, setSetting } from "@autopilot/db";
import type { OutboxPool } from "./outbox.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Alerts with the same kind and the same first 80 chars of message count as one while unacknowledged. */
export const ALERT_DEDUPE_PREFIX = 80;

const iso = (v: string | Date | null | undefined): string | null => (v == null ? null : new Date(v).toISOString());

/** What the DB knows per platform for the reply status (engagement-send.ts adds the live/capability bits). */
export type ReplyStatusFacts = Partial<Record<EngagementPlatform, { lastSentAt: string | null; lastError: string | null; lastHeldReason: string | null; waiting: number }>>;

/** An untriaged comment as the triage job sees it. */
export interface UntriagedComment {
  id: string;
  comment: InboundComment;
  ctx: TriageContext;
  /** The creator said "Not spam": re-triage without the promo rule (and never accept a model promo verdict). */
  skipPromo?: boolean;
}

export interface CursorRow {
  cursor: unknown;
  polledAt: Date | null;
}

export interface UpsertedDmThread {
  threadId: string;
  thread: DmThreadInput;
}

/** What the jobs need beyond the send-tick surface. Implemented by PgEngagementStore (and fakes in tests). */
export interface EngagementJobStore extends EngagementStore {
  loadSettings(): Promise<EngagementSettings>;
  upsertComments(comments: InboundComment[], now: Date): Promise<number>;
  listUntriaged(limit: number): Promise<UntriagedComment[]>;
  saveTriage(commentId: string, result: TriageResult, now: Date): Promise<void>;
  insertAction(commentId: string, kind: ActionKind, text: string | null, status: "planned" | "shadow", notBefore: Date | string, now: Date): Promise<boolean>;
  getCursor(platform: string): Promise<CursorRow | null>;
  setCursor(platform: string, cursor: unknown, now: Date): Promise<void>;
  upsertDmThreads(threads: DmThreadInput[], igUserId: string | null, now: Date): Promise<UpsertedDmThread[]>;
  latestDraft(threadId: string): Promise<{ id: string; forPlatformMessageId: string | null } | null>;
  insertDmDraft(threadId: string, forPlatformMessageId: string | null, text: string, bucket: string | null): Promise<void>;
}

/** A platform whose comments haven't been read for hours (engagement-poll.ts). Optional there so older fakes keep working. */
export interface StalePollStore {
  /** One 'comments-stale' alert per outage: none while one is open, nor again (once acknowledged) until a good poll. True when raised. */
  raiseCommentsStale(platform: EngagementPlatform, message: string, lastGoodPoll: Date | null, now: Date): Promise<boolean>;
  /** After a good poll: closes the open one (a timestamp; rows are never deleted). */
  resolveCommentsStale(platform: EngagementPlatform, now: Date): Promise<void>;
}

/** Run 4 (0012): promo list, ignored DM threads, reply-ready pings. Optional on the job stores so older fakes keep working. */
export interface InboxJobStore {
  loadPromoAccounts(): Promise<PromoAccount[]>;
  /** Open promo-spam verdicts from this author (by id, else lower-cased handle) on this platform. */
  promoHitCount(platform: EngagementPlatform, authorId: string | null, handle: string | null): Promise<number>;
  /** True when a new open row was added (an open row for the same key wins: on conflict do nothing). */
  addPromoAccount(platform: EngagementPlatform, authorKey: string, displayHandle: string | null, source: "manual" | "rule", now: Date): Promise<boolean>;
  /** Marks a promo thread ignored. False = the creator said "Not spam" for it: draft as usual. */
  ignoreDmThread(threadId: string, reason: string, now: Date): Promise<boolean>;
  pingState(now: Date): Promise<PingState>;
  insertReplyReadyAlert(commentId: string | null, platform: string, message: string, now: Date): Promise<void>;
}

interface ActionDbRow {
  id: string;
  comment_id: string;
  platform: EngagementPlatform;
  platform_comment_id: string;
  author_id: string | null;
  kind: ActionKind;
  text: string | null;
  idempotency_key: string;
  status: ActionStatus;
  not_before: string | Date;
  attempts: number;
  next_attempt_at: string | Date | null;
  origin: "auto" | "manual";
  created_at: string | Date;
  unreadable_since?: string | Date | null;
}

function toActionRow(r: ActionDbRow): EngagementActionRow {
  return {
    id: r.id,
    commentId: r.comment_id,
    platform: r.platform,
    platformCommentId: r.platform_comment_id,
    authorId: r.author_id,
    kind: r.kind,
    text: r.text,
    idempotencyKey: r.idempotency_key,
    status: r.status,
    notBefore: iso(r.not_before)!,
    attempts: r.attempts,
    nextAttemptAt: iso(r.next_attempt_at),
    origin: r.origin,
    createdAt: iso(r.created_at)!,
    unreadableSince: iso(r.unreadable_since),
  };
}

/** sent rows carry sent_at; a row still "sending" is timed by its claim (updated_at). */
const SENT_AT = "coalesce(a.sent_at, a.updated_at)";
/** Its thread didn't read (send.ts writes the reason). A planned row's updated_at then says since when, see markHeld. */
const unreadable = (col: string) => `coalesce(position('${THREAD_UNREADABLE.replace(/'/g, "''")}' in ${col}) > 0, false)`;
const FROM_ACTIONS = "from engagement_actions a join comments c on c.id = a.comment_id";

export class PgEngagementStore implements EngagementJobStore, InboxJobStore, StalePollStore {
  constructor(private readonly pool: OutboxPool) {}

  // ---- settings ----
  async loadSettings(): Promise<EngagementSettings> {
    return normalizeEngagement(await getSetting(this.pool, "engagement"));
  }

  /** Writes only the overlay keys (killed, killedReason) so defaults stay defaults. */
  async setKilled(reason: string, now: Date): Promise<void> {
    void now;
    const raw = await getSetting<unknown>(this.pool, "engagement");
    const overlay = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? { ...(raw as Record<string, unknown>) } : {};
    overlay.killed = true;
    overlay.killedReason = reason;
    await setSetting(this.pool, "engagement", overlay);
  }

  // ---- send tick ----
  async listDueActions(now: Date, limit = 20, platform?: EngagementPlatform): Promise<EngagementActionRow[]> {
    const { rows } = await this.pool.query(
      `select a.id, a.comment_id, c.platform, c.platform_comment_id, c.author_id, a.kind, a.text, a.idempotency_key, a.status,
              a.not_before, a.attempts, a.next_attempt_at, a.origin, a.created_at,
              case when ${unreadable("a.last_error")} then a.updated_at end as unreadable_since
         ${FROM_ACTIONS}
        where a.status = 'planned' and a.not_before <= $1 and (a.next_attempt_at is null or a.next_attempt_at <= $1)
          and ($3::text is null or c.platform = $3)
        order by ${unreadable("a.last_error")}, a.not_before limit $2`,
      [now, limit, platform ?? null],
    );
    return (rows as ActionDbRow[]).map(toActionRow);
  }

  async claimAction(id: string, now: Date): Promise<boolean> {
    const res = await this.pool.query(
      `update engagement_actions set status = 'sending', updated_at = $2 where id = $1 and status = 'planned' returning id`,
      [id, now],
    );
    return (res.rowCount ?? res.rows.length) === 1;
  }

  async markSent(id: string, platformActionId: string | null, now: Date): Promise<void> {
    await this.pool.query(
      `update engagement_actions set status = 'sent', sent_at = $3, platform_action_id = $2, updated_at = $3,
              attempts = attempts + case when status = 'sending' then 1 else 0 end
        where id = $1`,
      [id, platformActionId, now],
    );
  }

  async markRetry(id: string, nextAttemptAt: Date, error: string, now: Date): Promise<void> {
    await this.pool.query(
      `update engagement_actions set status = 'planned', attempts = attempts + 1, next_attempt_at = $2, last_error = $3, updated_at = $4 where id = $1`,
      [id, nextAttemptAt, error, now],
    );
  }

  async markFailed(id: string, error: string, now: Date): Promise<void> {
    await this.pool.query(
      `update engagement_actions set status = 'failed', attempts = attempts + 1, last_error = $2, updated_at = $3 where id = $1`,
      [id, error, now],
    );
  }

  async markUnknown(id: string, error: string, now: Date): Promise<void> {
    await this.pool.query(
      `update engagement_actions set status = 'unknown', attempts = attempts + 1, last_error = $2, updated_at = $3 where id = $1`,
      [id, error, now],
    );
  }

  async markCancelled(id: string, reason: string, now: Date): Promise<void> {
    await this.pool.query(
      `update engagement_actions set status = 'cancelled', last_error = $2, updated_at = $3 where id = $1 and status = 'planned'`,
      [id, reason, now],
    );
  }

  /** Rows still 'sending' whose claim (updated_at) is older than `olderThan`: a crashed send. */
  async listStaleSending(olderThan: Date, limit = 20): Promise<EngagementActionRow[]> {
    const { rows } = await this.pool.query(
      `select a.id, a.comment_id, c.platform, c.platform_comment_id, c.author_id, a.kind, a.text, a.idempotency_key, a.status,
              a.not_before, a.attempts, a.next_attempt_at, a.origin, a.created_at
         ${FROM_ACTIONS}
        where a.status = 'sending' and a.updated_at < $1
        order by a.updated_at limit $2`,
      [olderThan, limit],
    );
    return (rows as ActionDbRow[]).map(toActionRow);
  }

  async limitCounts(platform: EngagementPlatform, authorId: string | null, limits: EngagementLimits, now: Date): Promise<LimitCounts> {
    const t = now.getTime();
    const hourAgo = new Date(t - HOUR);
    const dayAgo = new Date(t - DAY);
    const personSince = new Date(t - limits.perPersonDays * DAY);
    const { rows } = await this.pool.query(
      `select count(*) filter (where c.platform = $1 and ${SENT_AT} > $3)::int as platform_hour,
              count(*) filter (where c.platform = $1 and ${SENT_AT} > $4)::int as platform_day,
              count(*) filter (where ${SENT_AT} > $4)::int as global_day,
              count(*) filter (where c.platform = $1 and a.kind = 'reply' and a.origin = 'auto' and c.author_id = $5 and ${SENT_AT} >= $6)::int as author_window
         ${FROM_ACTIONS}
        where a.status in ('sent','sending') and ${SENT_AT} <= $2 and ${SENT_AT} >= least($4::timestamptz, $6::timestamptz)`,
      [platform, now, hourAgo, dayAgo, authorId, personSince],
    );
    const r = rows[0] ?? {};
    return {
      platformHour: Number(r.platform_hour ?? 0),
      platformDay: Number(r.platform_day ?? 0),
      globalDay: Number(r.global_day ?? 0),
      authorWindow: authorId === null ? 0 : Number(r.author_window ?? 0),
    };
  }

  /** Newest first: actions that left 'sending' (or were decided without a send, e.g. "comment gone"). A thread that couldn't be read says nothing about sending. */
  async recentOutcomes(platform: EngagementPlatform, n: number): Promise<Array<{ ok: boolean; error?: string }>> {
    const { rows } = await this.pool.query(
      `select a.status, a.last_error ${FROM_ACTIONS}
        where c.platform = $1 and (a.status in ('sent','failed','unknown') or (a.status = 'planned' and a.attempts > 0))
          and not ${unreadable("a.last_error")}
        order by a.updated_at desc limit $2`,
      [platform, n],
    );
    return (rows as Array<{ status: ActionStatus; last_error: string | null }>).map((r) =>
      r.status === "sent" ? { ok: true } : { ok: false, ...(r.last_error != null ? { error: r.last_error } : {}) },
    );
  }

  /** True when inserted; skipped while an unacknowledged alert with the same kind + message prefix exists. */
  async recordAlert(alert: EngagementAlert): Promise<boolean> {
    const { rows } = await this.pool.query(
      `insert into alerts (kind, batch_item_id, platform, message, created_at)
       select $1, null, $2, $3, $4
        where not exists (select 1 from alerts where kind = $1 and acknowledged_at is null and left(message, ${ALERT_DEDUPE_PREFIX}) = left($3::text, ${ALERT_DEDUPE_PREFIX}))
       returning id`,
      [alert.kind, alert.platform, alert.message, alert.at],
    );
    return rows.length === 1;
  }

  /**
   * Reason on a held planned row (status and attempts untouched). True when the reason is new for the row.
   * updated_at moves only when its thread stops being readable: from then the row's 2 days count.
   */
  async markHeld(id: string, reason: string, now: Date): Promise<boolean> {
    const { rows } = await this.pool.query(
      `update engagement_actions set last_error = $2, updated_at = case when ${unreadable("$2::text")} and not ${unreadable("last_error")} then $3 else updated_at end
        where id = $1 and status = 'planned' and last_error is distinct from $2 returning id`,
      [id, reason, now],
    );
    return rows.length === 1;
  }

  /** One alert per kind + platform + exact message per 24 h (acknowledged or not). True when inserted. */
  async recordDailyAlert(alert: EngagementAlert, now: Date): Promise<boolean> {
    const { rows } = await this.pool.query(
      `insert into alerts (kind, batch_item_id, platform, message, created_at)
       select $1, null, $2, $3, $4
        where not exists (select 1 from alerts where kind = $1 and platform = $2 and message = $3 and created_at > $5::timestamptz - interval '24 hours')
       returning id`,
      [alert.kind, alert.platform, alert.message, alert.at, now],
    );
    return rows.length === 1;
  }

  /** Per platform, for `engagement_status`: newest sent reply, newest failed/unknown error, newest waiting reason. */
  async replyStatusFacts(): Promise<ReplyStatusFacts> {
    const { rows } = await this.pool.query(
      `select c.platform,
              max(a.sent_at) filter (where a.status = 'sent') as last_sent_at,
              (array_agg(a.last_error order by a.updated_at desc) filter (where a.status in ('failed','unknown') and a.last_error is not null))[1] as last_error,
              (array_agg(a.last_error order by a.updated_at desc, a.created_at desc) filter (where a.status = 'planned' and a.origin = 'manual' and a.last_error is not null))[1] as last_held,
              count(*) filter (where a.status in ('planned','sending') and a.origin = 'manual')::int as waiting
         ${FROM_ACTIONS}
        where a.kind = 'reply'
        group by c.platform`,
    );
    const out: ReplyStatusFacts = {};
    for (const r of rows as Array<Record<string, any>>) {
      out[r.platform as EngagementPlatform] = { lastSentAt: iso(r.last_sent_at), lastError: r.last_error ?? null, lastHeldReason: r.last_held ?? null, waiting: Number(r.waiting ?? 0) };
    }
    return out;
  }

  async saveEngagementStatus(status: EngagementStatus): Promise<void> {
    await setSetting(this.pool, ENGAGEMENT_STATUS_KEY, status);
  }

  // ---- ActionHistory ----
  async lastRepliesOn(platform: EngagementPlatform, n: number): Promise<string[]> {
    const { rows } = await this.pool.query(
      `select a.text ${FROM_ACTIONS}
        where c.platform = $1 and a.kind = 'reply' and a.status = 'sent' and a.text is not null
        order by ${SENT_AT} desc limit $2`,
      [platform, n],
    );
    return rows.map((r: { text: string }) => r.text);
  }

  async repliesToAuthorSince(platform: EngagementPlatform, authorId: string, since: Date): Promise<string[]> {
    const { rows } = await this.pool.query(
      `select a.text ${FROM_ACTIONS}
        where c.platform = $1 and c.author_id = $2 and a.kind = 'reply' and a.origin = 'auto' and a.status in ('sent','sending') and ${SENT_AT} >= $3
        order by ${SENT_AT} desc`,
      [platform, authorId, since],
    );
    return rows.map((r: { text: string | null }) => r.text ?? "");
  }

  async countSent(platform: EngagementPlatform | "all", since: Date): Promise<number> {
    const { rows } = await this.pool.query(
      `select count(*)::int as n ${FROM_ACTIONS}
        where a.status in ('sent','sending') and ${SENT_AT} >= $2 and ($1::text = 'all' or c.platform = $1)`,
      [platform, since],
    );
    return Number(rows[0]?.n ?? 0);
  }

  async textUseCount(platform: EngagementPlatform, text: string, since: Date): Promise<number> {
    const { rows } = await this.pool.query(
      `select count(*)::int as n ${FROM_ACTIONS}
        where c.platform = $1 and a.kind = 'reply' and a.text = $2 and a.status in ('sent','sending') and ${SENT_AT} >= $3`,
      [platform, text, since],
    );
    return Number(rows[0]?.n ?? 0);
  }

  async isBlockedAuthor(platform: EngagementPlatform, authorId: string): Promise<boolean> {
    const { rows } = await this.pool.query(`select 1 from engagement_blocklist where platform = $1 and author_id = $2`, [platform, authorId]);
    return rows.length > 0;
  }

  // ---- comments + triage ----
  /**
   * Inserts new comments (on conflict do nothing) and links each to its batch item by
   * platform_media_id = batch_items.platform_post_id. Our own replies in a thread are stored too
   * (is_own, parent = the comment) so a later read sees "human replied". Returns how many of
   * `comments` were new (own-reply rows aren't counted).
   */
  async upsertComments(comments: InboundComment[], now: Date): Promise<number> {
    let inserted = 0;
    const insert = (c: {
      platform: EngagementPlatform; id: string; media: string; parent: string | null; authorId: string | null; handle: string | null; text: string; isOwn: boolean; at: string;
    }) =>
      this.pool.query(
        `insert into comments (platform, platform_comment_id, platform_media_id, batch_item_id, parent_platform_id, author_id, author_handle, text, is_own, commented_at, fetched_at)
         values ($1, $2, $3, (select id from batch_items where platform = $1 and platform_post_id = $3 limit 1), $4, $5, $6, $7, $8, $9, $10)
         on conflict (platform, platform_comment_id) do nothing
         returning id`,
        [c.platform, c.id, c.media, c.parent, c.authorId, c.handle, c.text, c.isOwn, c.at, now],
      );
    for (const c of comments) {
      const res = await insert({
        platform: c.platform, id: c.platformCommentId, media: c.platformMediaId, parent: c.parentId ?? null,
        authorId: c.authorId, handle: c.authorHandle ?? null, text: c.text, isOwn: c.isOwn, at: c.createdAt,
      });
      if (res.rows.length === 1) inserted++;
      for (const r of c.ownRepliesInThread) {
        await insert({
          platform: c.platform, id: r.platformCommentId, media: c.platformMediaId, parent: c.platformCommentId,
          authorId: null, handle: null, text: r.text, isOwn: true, at: r.createdAt,
        });
      }
    }
    return inserted;
  }

  /** Comments without a triage row, not our own, newest first, with the post caption + pillar when linked. */
  async listUntriaged(limit: number): Promise<UntriagedComment[]> {
    const { rows } = await this.pool.query(
      `select c.id, c.platform, c.platform_comment_id, c.platform_media_id, c.parent_platform_id, c.author_id, c.author_handle,
              c.text, c.is_own, c.commented_at, bi.caption, m.pillar, (t.not_spam_at is not null) as not_spam,
              coalesce((select json_agg(json_build_object('platformCommentId', o.platform_comment_id, 'text', o.text, 'createdAt', o.commented_at) order by o.commented_at)
                          from comments o where o.platform = c.platform and o.parent_platform_id = c.platform_comment_id and o.is_own), '[]'::json) as own_replies
         from comments c
         left join comment_triage t on t.comment_id = c.id
         left join batch_items bi on bi.id = c.batch_item_id
         left join media m on m.id = bi.media_id
        where (t.comment_id is null or t.retriage_requested_at is not null) and not c.is_own
        order by (t.retriage_requested_at is not null) desc, c.commented_at desc limit $1`,
      [limit],
    );
    return rows.map((r: any): UntriagedComment => {
      const own = (Array.isArray(r.own_replies) ? r.own_replies : []) as Array<{ platformCommentId: string; text: string; createdAt: string }>;
      const comment: InboundComment = {
        platform: r.platform,
        platformCommentId: r.platform_comment_id,
        platformMediaId: r.platform_media_id,
        ...(r.parent_platform_id ? { parentId: r.parent_platform_id } : {}),
        authorId: r.author_id,
        ...(r.author_handle ? { authorHandle: r.author_handle } : {}),
        text: r.text,
        createdAt: iso(r.commented_at)!,
        isOwn: r.is_own,
        ownRepliesInThread: own.map((o) => ({ platformCommentId: o.platformCommentId, text: o.text, createdAt: iso(o.createdAt)! })),
      };
      const ctx: TriageContext = { ...(r.caption ? { postCaption: r.caption } : {}), pillar: r.pillar ?? null };
      return { id: r.id, comment, ctx, ...(r.not_spam ? { skipPromo: true } : {}) };
    });
  }

  async saveTriage(commentId: string, result: TriageResult, now: Date): Promise<void> {
    await this.pool.query(
      `insert into comment_triage (comment_id, bucket, confidence, draft_reply, reasons, model, refused, decided_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (comment_id) do update set bucket = excluded.bucket, confidence = excluded.confidence, draft_reply = excluded.draft_reply,
              reasons = excluded.reasons, model = excluded.model, refused = excluded.refused, decided_at = excluded.decided_at, retriage_requested_at = null
        where comment_triage.retriage_requested_at is not null`,
      [commentId, result.bucket, result.confidence, result.reply, result.reasons, result.model, result.refused ?? false, now],
    );
  }

  /** One reply + one hide per comment, ever. True when a row was inserted. */
  async insertAction(commentId: string, kind: ActionKind, text: string | null, status: "planned" | "shadow", notBefore: Date | string, now: Date): Promise<boolean> {
    const { rows } = await this.pool.query(
      `insert into engagement_actions (comment_id, kind, text, status, not_before, origin, created_at, updated_at)
       values ($1, $2, $3, $4, $5, 'auto', $6, $6) on conflict (comment_id, kind) do nothing returning id`,
      [commentId, kind, text, status, new Date(notBefore), now],
    );
    return rows.length === 1;
  }

  async getCursor(platform: string): Promise<CursorRow | null> {
    const { rows } = await this.pool.query(`select cursor, polled_at from engagement_cursors where platform = $1`, [platform]);
    const r = rows[0];
    return r ? { cursor: r.cursor ?? null, polledAt: r.polled_at ? new Date(r.polled_at) : null } : null;
  }

  async setCursor(platform: string, cursor: unknown, now: Date): Promise<void> {
    await this.pool.query(
      `insert into engagement_cursors (platform, cursor, polled_at) values ($1, $2::jsonb, $3)
       on conflict (platform) do update set cursor = excluded.cursor, polled_at = excluded.polled_at`,
      [platform, JSON.stringify(cursor ?? null), now],
    );
  }

  async raiseCommentsStale(platform: EngagementPlatform, message: string, lastGoodPoll: Date | null, now: Date): Promise<boolean> {
    const { rows } = await this.pool.query(
      `insert into alerts (kind, batch_item_id, platform, message, created_at)
       select 'comments-stale', null, $1, $2, $3
        where not exists (select 1 from alerts where kind = 'comments-stale' and platform = $1
                            and (acknowledged_at is null or created_at > coalesce($4::timestamptz, '-infinity')))
       returning id`,
      [platform, message, now, lastGoodPoll],
    );
    return rows.length === 1;
  }

  async resolveCommentsStale(platform: EngagementPlatform, now: Date): Promise<void> {
    await this.pool.query(`update alerts set acknowledged_at = $2 where kind = 'comments-stale' and platform = $1 and acknowledged_at is null`, [platform, now]);
  }

  // ---- DMs (read + draft only) ----
  async upsertDmThreads(threads: DmThreadInput[], igUserId: string | null, now: Date): Promise<UpsertedDmThread[]> {
    void now;
    const out: UpsertedDmThread[] = [];
    for (const t of threads) {
      if (igUserId && t.participantId === igUserId) continue; // a thread with ourselves is not a conversation
      const { rows } = await this.pool.query(
        `insert into dm_threads (platform, platform_thread_id, participant_id, participant_handle) values ('instagram', $1, $2, $3)
         on conflict (platform_thread_id) do update set participant_handle = coalesce(excluded.participant_handle, dm_threads.participant_handle)
         returning id`,
        [t.platformThreadId, t.participantId, t.handle ?? null],
      );
      const threadId = rows[0]?.id as string | undefined;
      if (!threadId) continue;
      for (const m of t.messages) {
        await this.pool.query(
          `insert into dm_messages (thread_id, platform_message_id, direction, text, sent_at) values ($1, $2, $3, $4, $5)
           on conflict (platform_message_id) do nothing`,
          [threadId, m.id, m.dir, m.text, m.at],
        );
      }
      await this.pool.query(
        `update dm_threads set
           last_inbound_at = (select max(sent_at) from dm_messages where thread_id = $1 and direction = 'in'),
           last_outbound_at = (select max(sent_at) from dm_messages where thread_id = $1 and direction = 'out')
         where id = $1`,
        [threadId],
      );
      out.push({ threadId, thread: t });
    }
    return out;
  }

  async latestDraft(threadId: string): Promise<{ id: string; forPlatformMessageId: string | null } | null> {
    const { rows } = await this.pool.query(
      `select d.id, m.platform_message_id from dm_drafts d left join dm_messages m on m.id = d.for_message_id
        where d.thread_id = $1 order by d.created_at desc limit 1`,
      [threadId],
    );
    const r = rows[0];
    return r ? { id: r.id, forPlatformMessageId: r.platform_message_id ?? null } : null;
  }

  async insertDmDraft(threadId: string, forPlatformMessageId: string | null, text: string, bucket: string | null): Promise<void> {
    await this.pool.query(
      `insert into dm_drafts (thread_id, for_message_id, text, bucket)
       values ($1, (select id from dm_messages where platform_message_id = $2), $3, $4)`,
      [threadId, forPlatformMessageId, text, bucket],
    );
  }

  // ---- inbox (run 4, migration 0012) ----
  async loadPromoAccounts(): Promise<PromoAccount[]> {
    const { rows } = await this.pool.query(`select platform, author_key from engagement_promo_accounts where removed_at is null`);
    return rows.map((r: { platform: EngagementPlatform; author_key: string }) => ({ platform: r.platform, authorKey: r.author_key }));
  }

  async promoHitCount(platform: EngagementPlatform, authorId: string | null, handle: string | null): Promise<number> {
    if (!authorId && !handle) return 0;
    const { rows } = await this.pool.query(
      `select count(*)::int as n from comments c join comment_triage t on t.comment_id = c.id
        where c.platform = $1 and t.bucket = 'spam_promo' and t.not_spam_at is null
          and (($2::text is not null and c.author_id = $2) or ($2::text is null and $3::text is not null and lower(c.author_handle) = $3))`,
      [platform, authorId, handle ? handle.replace(/^@+/, "").toLowerCase() : null],
    );
    return Number(rows[0]?.n ?? 0);
  }

  async addPromoAccount(platform: EngagementPlatform, authorKey: string, displayHandle: string | null, source: "manual" | "rule", now: Date): Promise<boolean> {
    const { rows } = await this.pool.query(
      `insert into engagement_promo_accounts (platform, author_key, display_handle, source, created_at) values ($1, $2, $3, $4, $5)
       on conflict (platform, author_key) where removed_at is null do nothing returning id`,
      [platform, authorKey, displayHandle, source, now],
    );
    return rows.length === 1;
  }

  /** False when the creator marked the thread "Not spam" (ignored_reason 'not-spam'): then it drafts normally. */
  async ignoreDmThread(threadId: string, reason: string, now: Date): Promise<boolean> {
    const { rows } = await this.pool.query(
      `select ignored_at is not null as ignored, coalesce(ignored_reason, '') = 'not-spam' as not_spam from dm_threads where id = $1`,
      [threadId],
    );
    if (rows[0]?.not_spam) return false;
    if (!rows[0]?.ignored) await this.pool.query(`update dm_threads set ignored_reason = $2, ignored_at = $3 where id = $1 and ignored_at is null`, [threadId, reason, now]);
    return true;
  }

  async pingState(now: Date): Promise<PingState> {
    const { rows } = await this.pool.query(
      `with p as (select max(created_at) as last_ping, max(created_at) filter (where comment_id is null) as last_digest,
                         count(*) filter (where comment_id is not null and created_at > $1::timestamptz - interval '1 hour')::int as last_hour
                    from alerts where kind = 'reply-ready')
       select p.last_ping, p.last_digest, p.last_hour,
              (select count(*)::int from engagement_actions a join comment_triage t on t.comment_id = a.comment_id
                where a.kind = 'reply' and a.status = 'shadow' and t.handled_at is null) as drafted,
              (select count(*)::int from comment_triage where bucket in ('flag','hide_flag') and handled_at is null) as flagged,
              (select coalesce(jsonb_object_agg(platform, jsonb_build_object('drafted', dr, 'flagged', fl)), '{}'::jsonb) from (
                 select c.platform, count(*) filter (where exists (select 1 from engagement_actions a where a.comment_id = t.comment_id and a.kind = 'reply' and a.status = 'shadow'))::int as dr,
                        count(*) filter (where t.bucket in ('flag','hide_flag'))::int as fl
                   from comment_triage t join comments c on c.id = t.comment_id where t.handled_at is null
                    and (t.bucket in ('flag','hide_flag') or exists (select 1 from engagement_actions a where a.comment_id = t.comment_id and a.kind = 'reply' and a.status = 'shadow'))
                  group by c.platform) x) as by_platform,
              (select count(*)::int from comment_triage t where t.handled_at is null and t.decided_at > coalesce(p.last_ping, '-infinity'::timestamptz)
                  and (t.bucket in ('flag','hide_flag') or exists (select 1 from engagement_actions a where a.comment_id = t.comment_id and a.kind = 'reply' and a.status = 'shadow'))) as fresh
         from p`,
      [now],
    );
    const r = rows[0] ?? {};
    return {
      sentLastHour: Number(r.last_hour ?? 0),
      lastPingAt: r.last_ping ? new Date(r.last_ping) : null,
      lastDigestAt: r.last_digest ? new Date(r.last_digest) : null,
      waiting: { drafted: Number(r.drafted ?? 0), flagged: Number(r.flagged ?? 0) },
      newSinceLastPing: Number(r.fresh ?? 0),
      byPlatform: (r.by_platform ?? {}) as NonNullable<PingState["byPlatform"]>,
    };
  }

  /**
   * Per-item pings (commentId set) insert a row. A digest (commentId null) is one open row per platform:
   * update the newest open one (message, created_at, pushed_at null so it pushes again) or insert; older
   * stacked digests of that platform and the legacy all-platform ones are acknowledged (superseded).
   */
  async insertReplyReadyAlert(commentId: string | null, platform: string, message: string, now: Date): Promise<void> {
    if (commentId === null) {
      const { rows } = await this.pool.query(
        `update alerts set message = $2, created_at = $3, pushed_at = null
          where id = (select id from alerts where kind = 'reply-ready' and comment_id is null and platform = $1 and acknowledged_at is null order by created_at desc, id limit 1)
          returning id`,
        [platform, message, now],
      );
      let keep = rows[0]?.id as string | undefined;
      if (!keep) keep = (await this.pool.query(`insert into alerts (kind, platform, message, comment_id, created_at) values ('reply-ready', $1, $2, null, $3) returning id`, [platform, message, now])).rows[0].id;
      await this.pool.query(
        `update alerts set acknowledged_at = $3, pushed_at = coalesce(pushed_at, $3)
          where kind = 'reply-ready' and comment_id is null and acknowledged_at is null and id <> $2 and (platform = $1 or platform = 'all')`,
        [platform, keep, now],
      );
      return;
    }
    await this.pool.query(`insert into alerts (kind, platform, message, comment_id, created_at) values ('reply-ready', $1, $2, $3, $4)`, [platform, message, commentId, now]);
  }
}
