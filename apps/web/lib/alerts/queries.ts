// Server only: the /alerts page reads and acknowledges alerts here. Acknowledge is a timestamp + the
// session that did it (migration 0008); rows are never removed.
import type { Pool } from "pg";
import { ALERT_KINDS, isAlertKind, type AlertKind, type AlertSource } from "@autopilot/core";

export type AlertState = "open" | "acknowledged";

export interface AlertView {
  id: string;
  kind: AlertKind;
  source: AlertSource;
  /** As stored: writers sanitise at write time. Rendered as text only. */
  message: string;
  createdAt: string;
  acknowledgedAt: string | null;
  batchId: string | null;
  /** The linked batch's week (YYYY-MM-DD), for "Open in calendar" (`/calendar?view=week&d=…`). */
  weekStart: string | null;
  batchItemId: string | null;
  /** The linked post's platform (batch_items.platform). */
  platform: string | null;
  /** YouTube title, else the first caption line, ≤80 chars. Never more caption text than this. */
  itemTitle: string | null;
  /** The linked post's scheduled time (ISO). */
  scheduledFor: string | null;
  /** reply-ready: the comment (null for a digest). */
  commentId: string | null;
  commentPlatform: string | null;
  /** The comment text, ≤200 chars. */
  commentText: string | null;
  /** The reply waiting for approval: the engagement_actions reply text, else the triage draft. */
  draftReply: string | null;
}

const TITLE_MAX = 80;
const COMMENT_MAX = 200;
/** Title, else the first non-empty caption line, bounded. */
export function previewTitle(title: string | null | undefined, caption: string | null | undefined): string | null {
  const t = (title ?? "").trim() || (caption ?? "").split("\n").map((l) => l.trim()).find(Boolean) || "";
  if (!t) return null;
  return t.length > TITLE_MAX ? `${t.slice(0, TITLE_MAX - 1)}…` : t;
}
const cap = (s: string | null | undefined, n: number): string | null => {
  const t = (s ?? "").trim();
  return t ? (t.length > n ? `${t.slice(0, n - 1)}…` : t) : null;
};

/** The Acknowledged tab looks this far back (by acknowledged_at). */
export const ACK_WINDOW_DAYS = 30;
/** Most cards one page shows. */
export const LIST_LIMIT = 200;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A ?kind= value from the URL → a known kind, or undefined (= unfiltered). Never reaches SQL unvalidated. */
export function parseKind(raw: unknown): AlertKind | undefined {
  return isAlertKind(raw) ? raw : undefined;
}

export function parseState(raw: unknown): AlertState {
  return raw === "acknowledged" ? "acknowledged" : "open";
}

/** Only well-formed, de-duplicated uuids, capped at LIST_LIMIT. */
export function cleanIds(raw: unknown[]): string[] {
  const out = new Set<string>();
  for (const x of raw) {
    if (typeof x === "string" && UUID.test(x)) out.add(x.toLowerCase());
    if (out.size >= LIST_LIMIT) break;
  }
  return [...out];
}

const ackSince = (now: Date) => new Date(now.getTime() - ACK_WINDOW_DAYS * 86_400_000);

/** The where clause for a tab (pushes its own params). */
function stateWhere(state: AlertState, now: Date, params: unknown[]): string {
  if (state === "open") return "a.acknowledged_at is null";
  params.push(ackSince(now));
  return `a.acknowledged_at >= $${params.length}`;
}

/** `limit` (1..LIST_LIMIT, default LIST_LIMIT). `excludeInbox` (F20): leave out stored reply-ready rows; the Inbox is where that work lives. */
export async function listAlerts(pool: Pool, opts: { state: AlertState; kind?: AlertKind; now?: Date; limit?: number; excludeInbox?: boolean }): Promise<AlertView[]> {
  const now = opts.now ?? new Date();
  const kind = parseKind(opts.kind);
  const params: unknown[] = [];
  let where = stateWhere(opts.state, now, params);
  if (kind) {
    params.push(kind);
    where += ` and a.kind = $${params.length}`;
  }
  if (opts.excludeInbox) where += ` and a.kind <> 'reply-ready'`;
  params.push(Math.min(Math.max(Math.floor(opts.limit ?? LIST_LIMIT), 1), LIST_LIMIT));
  const order = opts.state === "open" ? "a.created_at desc, a.id" : "a.acknowledged_at desc, a.id";
  const { rows } = await pool.query(
    `select a.id, a.kind, a.platform, a.message, a.created_at, a.acknowledged_at, a.batch_item_id, bi.batch_id,
            to_char(b.week_start, 'YYYY-MM-DD') as week_start,
            bi.platform as item_platform, bi.title as item_title, left(bi.caption, 400) as item_caption, bi.scheduled_for,
            c.id as comment_id, c.platform as comment_platform, left(c.text, 400) as comment_text,
            coalesce(nullif(trim(ea.text), ''), ct.draft_reply) as draft_reply
       from alerts a left join batch_items bi on bi.id = a.batch_item_id left join batches b on b.id = bi.batch_id
       left join comments c on c.id = a.comment_id
       left join comment_triage ct on ct.comment_id = c.id
       left join lateral (select e.text from engagement_actions e where e.comment_id = c.id and e.kind = 'reply' order by e.created_at desc limit 1) ea on true
      where ${where}
      order by ${order}
      limit $${params.length}`,
    params,
  );
  return rows.map((r) => ({
    id: r.id as string,
    kind: r.kind as AlertKind,
    source: r.platform as AlertSource,
    message: r.message as string,
    createdAt: new Date(r.created_at as Date | string).toISOString(),
    acknowledgedAt: r.acknowledged_at ? new Date(r.acknowledged_at as Date | string).toISOString() : null,
    batchId: (r.batch_id as string | null) ?? null,
    weekStart: (r.week_start as string | null) ?? null,
    batchItemId: (r.batch_item_id as string | null) ?? null,
    platform: (r.item_platform as string | null) ?? null,
    itemTitle: previewTitle(r.item_title as string | null, r.item_caption as string | null),
    scheduledFor: r.scheduled_for ? new Date(r.scheduled_for as Date | string).toISOString() : null,
    commentId: (r.comment_id as string | null) ?? null,
    commentPlatform: (r.comment_platform as string | null) ?? null,
    commentText: cap(r.comment_text as string | null, COMMENT_MAX),
    draftReply: cap(r.draft_reply as string | null, COMMENT_MAX),
  }));
}

/** Per-kind counts for a tab's chips. Unknown kinds in the DB (free text) are left out. */
export async function countByKind(pool: Pool, state: AlertState, now: Date = new Date(), opts: { excludeInbox?: boolean } = {}): Promise<Partial<Record<AlertKind, number>>> {
  const params: unknown[] = [];
  const where = stateWhere(state, now, params) + (opts.excludeInbox ? ` and a.kind <> 'reply-ready'` : "");
  const { rows } = await pool.query(`select a.kind, count(*)::int as n from alerts a where ${where} group by a.kind`, params);
  const out: Partial<Record<AlertKind, number>> = {};
  for (const r of rows as Array<{ kind: string; n: number }>) if (isAlertKind(r.kind)) out[r.kind] = r.n;
  return out;
}

export function countOpenByKind(pool: Pool): Promise<Partial<Record<AlertKind, number>>> {
  return countByKind(pool, "open");
}

/** Acknowledges the given open alerts; already-acknowledged rows are left as they are. Returns how many changed. */
export async function acknowledge(pool: Pool, ids: string[], sessionId: string, now: Date = new Date()): Promise<number> {
  const clean = cleanIds(ids);
  if (clean.length === 0) return 0;
  const { rowCount } = await pool.query(
    `update alerts set acknowledged_at = $2, acknowledged_session = $3
      where id = any($1::uuid[]) and acknowledged_at is null`,
    [clean, now, sessionId],
  );
  return rowCount ?? 0;
}

/**
 * Acknowledges every open alert (of one kind, when given), however many there are. An unknown kind acknowledges nothing.
 * `before`: only alerts he can have seen, raised up to that moment. `excludeInbox`: leave the Inbox's own rows. Returns how many changed.
 */
export async function acknowledgeAll(pool: Pool, sessionId: string, kind?: AlertKind, now: Date = new Date(), o: { before?: Date; excludeInbox?: boolean } = {}): Promise<number> {
  const k = parseKind(kind);
  if (kind !== undefined && !k) return 0; // a bad filter must not widen to "all open"
  const { rowCount } = await pool.query(
    `update alerts set acknowledged_at = $1, acknowledged_session = $2
      where acknowledged_at is null and ($3::text is null or kind = $3) and ($4::timestamptz is null or created_at <= $4)${o.excludeInbox ? " and kind <> 'reply-ready'" : ""}`,
    [now, sessionId, k ?? null, o.before ?? null],
  );
  return rowCount ?? 0;
}

const KIND_LABEL: Record<AlertKind, string> = {
  "final-failure": "Failed",
  "unknown-outcome": "Unknown outcome",
  "cap-breach": "Cap reached",
  duplicate: "Duplicate",
  "token-health": "Token health",
  auth: "Login",
  "engagement-kill": "Engagement stopped",
  "engagement-failure": "Engagement failed",
  "engagement-unknown": "Engagement unknown",
  "engagement-mode": "Engagement mode",
  "metrics-health": "Metrics",
  config: "Configuration",
  "ready-for-approval": "Ready for approval",
  "settings-change": "Settings change",
  "reply-ready": "Reply ready",
  "auto-scheduled": "Scheduled",
  "batch-ready": "Next week drafted",
  "review-waiting": "Review reminder",
  "report-ready": "Weekly report",
  "missed-slot": "Missed post",
  "trial-reels-ready": "Trial reels",
  "duplicate-held": "Duplicate held",
  "drafts-rolled": "Drafts moved",
  "comments-stale": "Comments not read",
  "edit-ready": "New edit",
};

export function kindLabel(kind: AlertKind): string {
  return KIND_LABEL[kind];
}

/** Chip order: the kinds as declared in core. */
export const KIND_ORDER: readonly AlertKind[] = ALERT_KINDS;

const SOURCE_LABEL: Record<AlertSource, string> = {
  instagram: "Instagram",
  youtube: "YouTube",
  tiktok: "TikTok",
  snapchat: "Snapchat",
  web: "Login",
  meta: "Meta",
  zernio: "Zernio",
  all: "All platforms",
};

/** Free text in the DB: anything unexpected shows as "other", never echoed. */
export function sourceLabel(source: string): string {
  return (SOURCE_LABEL as Record<string, string>)[source] ?? "other";
}
