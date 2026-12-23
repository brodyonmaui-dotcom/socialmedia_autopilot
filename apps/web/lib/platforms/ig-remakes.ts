/** Server only: the other tries of a reel, and what became of a new one he asked for. */
import { localClock12, localDate } from "@autopilot/core";
import { earlierTries, madeFrom } from "@autopilot/media/src/cloud-remake.js";
import { getCloudQueue, type OpenAsk } from "@autopilot/media/src/cloud-queue.js";
import type { Pool } from "pg";
import { loadClaudeList } from "../review/claude-list.js";
import type { Queryable } from "../uploads/data.js";
import { judgePost, latest, loadIgPosts, type IgPost } from "./ig-posts.js";
import { dayLabel } from "./view.js";

export interface NextTry {
  text: string;
  href: string;
}
export interface Tries {
  /** Every posted try of this video, this one included, newest first. */
  posted: IgPost[];
  /** A new try that isn't out yet: on Claude's list, in Review or in the calendar. */
  next: NextTry | null;
}

export async function loadTries(pool: Pool, post: IgPost, now: Date, timeZone: string): Promise<Tries> {
  const media = await earlierTries(pool, post.mediaId);
  const { rows } = await pool.query(
    `select m.id as media_id, m.lifecycle, bi.id as item_id, bi.status, bi.scheduled_for
       from media m left join batch_items bi on bi.media_id = m.id and bi.platform = 'instagram' and bi.status not in ('rejected','failed') where m.id = any($1::uuid[])`,
    [media],
  );
  const all = rows as Array<{ media_id: string; lifecycle: string; item_id: string | null; status: string | null; scheduled_for: Date | null }>;
  const posted = await loadIgPosts(pool, { now, itemIds: all.filter((r) => r.status === "published").map((r) => r.item_id!) });
  const ids = new Set(posted.map((p) => p.itemId));
  const onList = (await loadClaudeList(pool, now, timeZone)).rows;
  const asks = (await getCloudQueue(pool)).asks.filter((a) => !a.gone && a.remake && ids.has(a.remake.itemId));
  const row = onList.find((r) => !r.cant && asks.some((a) => a.id === r.id));
  // The same video planned again isn't a new try.
  const out = new Set(posted.map((p) => p.mediaId));
  const fresh = all.filter((r) => !out.has(r.media_id));
  const planned = fresh.find((r) => r.item_id && ["draft", "approved", "queued"].includes(r.status!) && r.scheduled_for);
  const next = row
    ? { text: `A new try is on Claude's list. ${row.when}.`, href: "/review" }
    : fresh.some((r) => r.lifecycle === "review")
      ? { text: "A new try is waiting for you in Review.", href: "/review" }
      : planned
        ? { text: `A new try is planned for ${dayLabel(localDate(planned.scheduled_for!, timeZone), localDate(now, timeZone)).replace(/^To/, "to")}, ${localClock12(planned.scheduled_for!, timeZone)}${planned.status === "draft" ? ", but not approved yet" : ""}.`, href: `/calendar?day=${localDate(planned.scheduled_for!, timeZone)}` }
        : null;
  return { posted, next };
}

/** What an editing session needs to know about the post a new try starts from. */
export interface RemakeBrief {
  previous: Awaited<ReturnType<typeof madeFrom>>;
  postedAt: string | null;
  caption: string | null;
  tries: number;
  views: number | null;
  avgWatchS: number | null;
  skippedPct: number | null;
  judged: string | null;
}
export async function remakeBriefs(db: Queryable, asks: readonly OpenAsk[], now = new Date()): Promise<Map<string, RemakeBrief>> {
  const mine = asks.filter((a) => a.remake);
  const out = new Map<string, RemakeBrief>();
  if (!mine.length) return out;
  const posts = await loadIgPosts(db, { now });
  for (const a of mine) {
    const post = posts.find((p) => p.itemId === a.remake!.itemId) ?? (await loadIgPosts(db, { now, itemIds: [a.remake!.itemId] }))[0];
    const now1 = post ? latest(post) : null;
    const j = post ? judgePost(post, posts, now) : null;
    out.set(a.id, {
      previous: await madeFrom(db, a.remake!.mediaId),
      postedAt: post?.postedAt ?? null,
      caption: post?.caption ?? null,
      tries: (await earlierTries(db, a.remake!.mediaId)).length,
      views: now1?.views ?? null,
      avgWatchS: now1?.avgWatchS == null ? null : Math.round(now1.avgWatchS * 10) / 10,
      skippedPct: now1?.skippedPct == null ? null : Math.round(now1.skippedPct),
      judged: j ? [j.text, j.hint].filter(Boolean).join(" ") : null,
    });
  }
  return out;
}
