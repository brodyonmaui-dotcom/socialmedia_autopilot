// Server-only: the cheap, read-only counts behind the shell's badges, plus the newest open alerts for
// the Notifications pop-over.
import { SENT_BACK_SQL } from "@autopilot/core";
import type { Pool } from "pg";
import { UNSORTED_COUNT_SQL } from "../lib/library/data.js";
import type { FrameCounts } from "./app-nav.js";

export const FRAME_COUNT_SQL = {
  draftPosts: "select count(*)::int as n from batch_items where status = 'draft'",
  flagged: "select count(*)::int as n from comment_triage where bucket in ('flag', 'hide_flag') and handled_at is null",
  dmsOpen: "select count(*)::int as n from dm_threads where handled_at is null and last_inbound_at > now() - interval '24 hours'",
  /** Event alerts only: stored reply-ready rows are the Inbox's work (F20), counted there. */
  openAlerts: "select count(*)::int as n from alerts where acknowledged_at is null and kind <> 'reply-ready'",
  /** Same predicate as the Sort your library queue. */
  unsorted: UNSORTED_COUNT_SQL,
  /** Same predicate as listReviewItems / countReviewItems (@autopilot/media auto-edit-store). */
  review: `select count(*)::int as n from media m where m.lifecycle = 'review' and m.role = 'final' and m.status <> 'archived' and not ${SENT_BACK_SQL("m")}`,
} as const;

const n = (rows: Array<Record<string, unknown>>): number => Number(rows[0]?.n ?? 0);

/** Badge counts; a failing query leaves its badge off (the page itself still renders). */
export async function loadFrameCounts(pool: Pool): Promise<FrameCounts> {
  const [d, f, m, a, u, rv] = await Promise.allSettled([
    pool.query(FRAME_COUNT_SQL.draftPosts),
    pool.query(FRAME_COUNT_SQL.flagged),
    pool.query(FRAME_COUNT_SQL.dmsOpen),
    pool.query(FRAME_COUNT_SQL.openAlerts),
    pool.query(FRAME_COUNT_SQL.unsorted),
    pool.query(FRAME_COUNT_SQL.review),
  ]);
  return {
    draftPosts: d.status === "fulfilled" ? n(d.value.rows) : undefined,
    flagged: f.status === "fulfilled" ? n(f.value.rows) : undefined,
    dmsOpen: m.status === "fulfilled" ? n(m.value.rows) : undefined,
    openAlerts: a.status === "fulfilled" ? n(a.value.rows) : undefined,
    unsorted: u.status === "fulfilled" ? n(u.value.rows) : undefined,
    review: rv.status === "fulfilled" ? n(rv.value.rows) : undefined,
  };
}
