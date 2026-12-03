/**
 * "Sort your library" (ROADMAP-auto-edit S1.2, server only + pure helpers). One card per unsorted clip (finished,
 * lifecycle 'new', visible in the library) with big buttons Posted already · Ready to post · Archive. A clip that
 * looks like one of the account's posts the app didn't make (account_posts with no batch item: posted by hand) comes
 * pre-ticked as Posted already. Fingerprints aren't available for account posts (the platforms don't give the file),
 * so the match is by duration (±0.3 s) and date (the clip's capture/upload day within ±3 days of the post). Only
 * YouTube reports a duration (Instagram's Graph API has no such field), so in practice the hints come from YouTube posts.
 * Read-only here; the taps go through applyCreatorLifecycle (packages/db/src/lifecycle.ts).
 */
import { isVideoType, NOT_EXAMPLE_SQL, type Platform, type VideoType } from "@autopilot/core";
import { mediaLabel } from "../batches/pg-store.js";
import type { Db } from "./data.js";

export const MATCH_DURATION_S = 0.3;
export const MATCH_DAYS = 3;
/** Two clips this close to the same post are a tie: neither is pre-ticked (a wrong tick is worse than none). */
export const MATCH_TIE_S = 0.05;
/** Cards loaded per page. */
export const SORT_PAGE = 60;

export interface SortClip {
  id: string;
  durationS: number | null;
  /** coalesce(captured_at, created_at), ISO. */
  at: string;
}

export interface HandPost {
  id: string;
  platform: Platform;
  publishedAt: string;
  durationS: number | null;
  permalink: string;
}

export interface PostedHint {
  platform: Platform;
  publishedAt: string;
  permalink: string;
}

/**
 * Pure. For each hand-made post, the one clip whose duration is within ±0.3 s and whose date is within ±3 days; the
 * closest duration wins, a tie (within 0.05 s) or a clip without a duration matches nothing. A clip can collect hints
 * from several platforms (the same video posted by hand on Instagram and TikTok).
 */
export function suggestPosted(clips: readonly SortClip[], posts: readonly HandPost[]): Map<string, PostedHint[]> {
  const out = new Map<string, PostedHint[]>();
  const dayMs = 86_400_000;
  for (const p of posts) {
    if (p.durationS == null || !Number.isFinite(p.durationS)) continue;
    const pt = Date.parse(p.publishedAt);
    if (!Number.isFinite(pt)) continue;
    const near = clips
      .filter((c) => c.durationS != null && Number.isFinite(c.durationS) && Math.abs(c.durationS - p.durationS!) <= MATCH_DURATION_S + 1e-9)
      .filter((c) => {
        const ct = Date.parse(c.at);
        return Number.isFinite(ct) && Math.abs(ct - pt) <= MATCH_DAYS * dayMs;
      })
      .map((c) => ({ c, d: Math.abs(c.durationS! - p.durationS!) }))
      .sort((a, b) => a.d - b.d || a.c.id.localeCompare(b.c.id));
    const best = near[0];
    if (!best) continue;
    if (near[1] && near[1].d - best.d <= MATCH_TIE_S) continue;
    const list = out.get(best.c.id) ?? [];
    if (!list.some((h) => h.platform === p.platform && h.permalink === p.permalink)) list.push({ platform: p.platform, publishedAt: p.publishedAt, permalink: p.permalink });
    out.set(best.c.id, list);
  }
  return out;
}

export interface SortCard {
  mediaId: string;
  label: string;
  hasPoster: boolean;
  durationS: number | null;
  folder: string | null;
  videoType: VideoType | null;
  /** coalesce(captured_at, created_at), ISO. */
  at: string;
  /** Pre-tick "Posted already" when non-empty. */
  postedHints: PostedHint[];
}

export interface SortQueue {
  cards: SortCard[];
  /** Every unsorted clip (cards holds at most SORT_PAGE). */
  total: number;
}

/** Visible in the library: not archived, a clean file, not hidden by a touch-up fix (same predicates as the library). */
const VISIBLE_SQL = `m.status <> 'archived' and coalesce(m.r2_key, '') <> ''
  and not exists (select 1 from media_fixes hf where hf.fixed_media_id = m.id and hf.status in ('queued','running','done','discarded','failed'))
  and not exists (select 1 from media_fixes hk where hk.media_id = m.id and hk.status = 'kept')`;

/** Unsorted clips (finished, lifecycle 'new'), oldest first so the backlog clears in order, with posted hints. */
export async function loadSortQueue(db: Db, o: { limit?: number } = {}): Promise<SortQueue> {
  const limit = Math.max(1, Math.min(200, o.limit ?? SORT_PAGE));
  // F33: style examples (other creators' videos) are never sorted into the posting flow.
  const where = `m.role = 'final' and m.lifecycle = 'new' and ${NOT_EXAMPLE_SQL("m")} and ${VISIBLE_SQL}`;
  const total = Number((await db.query(`select count(*)::int as n from media m where ${where}`)).rows[0]?.n ?? 0);
  const { rows } = (await db.query(
    `select m.id, m.source_path, m.duration_s, m.poster_key, m.folder, m.video_type, coalesce(m.captured_at, m.created_at) as at
       from media m where ${where}
      order by coalesce(m.captured_at, m.created_at) asc, m.id asc
      limit $1`,
    [limit],
  )) as { rows: Array<{ id: string; source_path: string | null; duration_s: string | number | null; poster_key: string | null; folder: string | null; video_type: string | null; at: Date }> };
  const clips: SortClip[] = rows.map((r) => ({ id: r.id, durationS: num(r.duration_s), at: new Date(r.at).toISOString() }));
  const hints = suggestPosted(clips, await loadHandPosts(db, clips));
  return {
    total,
    cards: rows.map((r, i) => ({
      mediaId: r.id,
      label: mediaLabel(r.source_path, r.id),
      hasPoster: !!r.poster_key,
      durationS: clips[i]!.durationS,
      folder: r.folder,
      videoType: isVideoType(r.video_type) ? r.video_type : null,
      at: clips[i]!.at,
      postedHints: hints.get(r.id) ?? [],
    })),
  };
}

const num = (v: unknown): number | null => {
  const n = v == null || v === "" ? NaN : Number(v);
  return Number.isFinite(n) ? n : null;
};

/** Account posts the app didn't make (no batch item), published around these clips' dates. Empty before 0011. */
async function loadHandPosts(db: Db, clips: readonly SortClip[]): Promise<HandPost[]> {
  const times = clips.map((c) => Date.parse(c.at)).filter(Number.isFinite);
  if (times.length === 0) return [];
  const pad = (MATCH_DAYS + 1) * 86_400_000;
  const from = new Date(Math.min(...times) - pad).toISOString();
  const to = new Date(Math.max(...times) + pad).toISOString();
  try {
    const { rows } = await db.query(
      `select id, platform, published_at, duration_s, permalink from account_posts
        where batch_item_id is null and duration_s is not null and published_at between $1::timestamptz and $2::timestamptz`,
      [from, to],
    );
    return (rows as Array<{ id: string; platform: Platform; published_at: Date; duration_s: string | number; permalink: string }>).map((r) => ({
      id: String(r.id),
      platform: r.platform,
      publishedAt: new Date(r.published_at).toISOString(),
      durationS: num(r.duration_s),
      permalink: String(r.permalink),
    }));
  } catch (err) {
    if ((err as { code?: string }).code === "42P01") return []; // no account_posts table yet
    throw err;
  }
}

/** Set (or clear) the video type of these clips (Sort card chips). Finished or raw, any lifecycle but used. */
export async function setVideoType(db: Db, mediaIds: readonly string[], type: VideoType | null, now: Date = new Date()): Promise<number> {
  if (mediaIds.length === 0) return 0;
  const r = await db.query(`update media set video_type = $2, updated_at = $3 where id = any($1::uuid[]) and lifecycle <> 'used' returning id`, [[...mediaIds], type, now.toISOString()]);
  return r.rows.length;
}

/**
 * Bulk "Set type…": sets (or clears) the type of many clips through setVideoType (the same write the Sort card chips use; it
 * only touches media.video_type, never lifecycle or role) and returns what each changed clip had before, so Undo can put it back.
 */
export async function setVideoTypeBulk(db: Db, mediaIds: readonly string[], type: VideoType | null, now: Date = new Date()): Promise<{ changed: number; previous: Array<{ mediaId: string; type: VideoType | null }> }> {
  if (mediaIds.length === 0) return { changed: 0, previous: [] };
  const { rows } = (await db.query(`select id, video_type from media where id = any($1::uuid[]) and lifecycle <> 'used' and video_type is distinct from $2`, [[...mediaIds], type])) as { rows: Array<{ id: string; video_type: string | null }> };
  const previous = rows.map((r) => ({ mediaId: String(r.id), type: isVideoType(r.video_type) ? r.video_type : null }));
  const changed = await setVideoType(db, previous.map((p) => p.mediaId), type, now);
  return { changed, previous };
}

/** Undo of setVideoTypeBulk: each clip back to its earlier type (grouped, so a few statements at most). */
export async function restoreVideoTypes(db: Db, previous: ReadonlyArray<{ mediaId: string; type: VideoType | null }>, now: Date = new Date()): Promise<number> {
  const by = new Map<VideoType | null, string[]>();
  for (const p of previous) (by.get(p.type) ?? by.set(p.type, []).get(p.type)!).push(p.mediaId);
  let n = 0;
  for (const [type, ids] of by) n += await setVideoType(db, ids, type, now);
  return n;
}
