// F29: TikTok "Reach check". Pure view helpers + one read-only query (latest snapshot per published TikTok post).
// For You share comes from Zernio impressionSources (Business-app connections, T+24-48 h): stored on post_metrics.metrics.forYouShare.
import type { Pool } from "pg";

/** A post counts as "No For You reach" when the For You share is under 5 % once 48 h have passed. */
export const NO_FOR_YOU_BELOW = 0.05;
export const NO_FOR_YOU_AFTER_H = 48;
export const REACH_ROWS = 20;
/** The banner looks at this many newest posts and fires when this many of them have no For You reach. */
export const BANNER_WINDOW = 5;
export const BANNER_THRESHOLD = 3;

export const REACH_SQL = `select bi.id, bi.scheduled_for, pm.metrics
  from batch_items bi
  left join lateral (select metrics from post_metrics where batch_item_id = bi.id order by captured_at desc limit 1) pm on true
 where bi.platform = 'tiktok' and bi.status = 'published'
 order by bi.scheduled_for desc limit ${REACH_ROWS}`;

export interface ReachRow {
  id: string;
  postedAt: string;
  views: number | null;
  /** 0-1, null = not reported (developer-app connection, or TikTok hasn't filled it yet). */
  forYouShare: number | null;
  /** Older than 48 h. */
  settled: boolean;
  noForYou: boolean;
}

const n = (v: unknown): number | null => (v === null || v === undefined || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);

export function reachRow(r: { id: string; scheduled_for: unknown; metrics: unknown }, now: Date): ReachRow {
  const m = (r.metrics ?? {}) as Record<string, unknown>;
  const at = new Date(r.scheduled_for as string | Date);
  const forYouShare = n(m.forYouShare);
  const settled = now.getTime() - at.getTime() >= NO_FOR_YOU_AFTER_H * 3600_000;
  return { id: r.id, postedAt: at.toISOString(), views: n(m.views), forYouShare, settled, noForYou: settled && forYouShare !== null && forYouShare < NO_FOR_YOU_BELOW };
}

export function reachRows(rows: Array<{ id: string; scheduled_for: unknown; metrics: unknown }>, now: Date): ReachRow[] {
  return rows.map((r) => reachRow(r, now));
}

/** Rows are newest first. True when at least 3 of the newest 5 posts have no For You reach. */
export function limitingBanner(rows: ReachRow[]): boolean {
  return rows.slice(0, BANNER_WINDOW).filter((r) => r.noForYou).length >= BANNER_THRESHOLD;
}

export const fmtForYou = (s: number | null): string => (s === null ? "Not reported" : `${Math.round(s * 100)}%`);

/** Menu path comes from third-party guides, not TikTok's docs. */
export const ACCOUNT_CHECK_PATH = "Profile > menu > Settings and privacy > Account check (the path may differ by app version)";

export async function loadReachCheck(pool: Pick<Pool, "query">, now: Date): Promise<{ rows: ReachRow[]; banner: boolean; anyReported: boolean }> {
  const { rows } = await pool.query(REACH_SQL);
  const view = reachRows(rows as Array<{ id: string; scheduled_for: unknown; metrics: unknown }>, now);
  return { rows: view, banner: limitingBanner(view), anyReported: view.some((r) => r.forYouShare !== null) };
}
