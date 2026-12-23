/** The Instagram reels the app posted: which ones were trial reels, their numbers, and how they compare with his others. */
import { median, wasTrial } from "@autopilot/analytics";
import type { Queryable } from "../uploads/data.js";

export interface IgPoint {
  /** Hours after posting. */
  ageH: number;
  views: number | null;
  reach: number | null;
  likes: number | null;
  comments: number | null;
  saves: number | null;
  shares: number | null;
  avgWatchS: number | null;
  /** Percent gone within the first 3 seconds. */
  skippedPct: number | null;
}
export interface IgPost {
  itemId: string;
  mediaId: string;
  title: string;
  caption: string;
  postedAt: string;
  url: string | null;
  trial: boolean;
  /** Meant as a trial reel, but Instagram said no and it went out as a regular one. */
  refused: boolean;
  durationS: number | null;
  /** Oldest first, at most one a day. */
  points: IgPoint[];
}

export const IG_POSTS_DAYS = 120;
const HOUR = 3_600_000;
const n = (v: unknown): number | null => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));

export async function loadIgPosts(db: Queryable, o: { now: Date; itemIds?: readonly string[] }): Promise<IgPost[]> {
  const { rows } = await db.query(
    `select bi.id, bi.media_id, bi.caption, bi.scheduled_for, bi.platform_post_url, bi.trial, m.duration_s, m.source_path,
            (select a.title from auto_edits a where a.result_media_id = m.id order by a.finished_at desc nulls last limit 1) as title
       from batch_items bi join media m on m.id = bi.media_id
      where bi.platform = 'instagram' and bi.status = 'published'
        and case when $2::uuid[] is null then bi.scheduled_for > $1 else bi.id = any($2::uuid[]) end
      order by bi.scheduled_for desc limit 200`,
    [new Date(o.now.getTime() - IG_POSTS_DAYS * 24 * HOUR).toISOString(), o.itemIds ? [...o.itemIds] : null],
  );
  const posts = rows as Array<Record<string, any>>;
  if (!posts.length) return [];
  // Two sources: the post itself by its id (post-numbers job), and the account's list of posts (account-ingest).
  const ids = posts.map((p) => String(p.id));
  const [byId, listed] = await Promise.all([
    db.query(`select batch_item_id as id, captured_at as at, metrics from post_metrics where batch_item_id = any($1::uuid[])`, [ids]),
    db.query(
      `select distinct on (p.batch_item_id, s.captured_at::date) p.batch_item_id as id, s.captured_at as at, s.views, s.reach, s.likes, s.comments, s.saves, s.shares, s.avg_watch_s
         from account_posts p join account_post_snapshots s on s.account_post_id = p.id
        where p.platform = 'instagram' and p.batch_item_id = any($1::uuid[]) order by p.batch_item_id, s.captured_at::date, s.captured_at desc`,
      [ids],
    ),
  ]);
  const all = new Map<string, Array<{ at: number; p: Omit<IgPoint, "ageH"> }>>(ids.map((id) => [id, []]));
  for (const r of byId.rows as Array<Record<string, any>>) {
    const m = r.metrics ?? {};
    const watch = n(m.avgWatchTime);
    all.get(String(r.id))!.push({ at: Date.parse(new Date(r.at).toISOString()), p: { views: n(m.views), reach: n(m.reach), likes: n(m.likes), comments: n(m.comments), saves: n(m.saves), shares: n(m.shares), avgWatchS: watch == null ? null : watch / 1000, skippedPct: n(m.skipRate) } });
  }
  for (const r of listed.rows as Array<Record<string, any>>)
    all.get(String(r.id))!.push({ at: Date.parse(new Date(r.at).toISOString()), p: { views: n(r.views), reach: n(r.reach), likes: n(r.likes), comments: n(r.comments), saves: n(r.saves), shares: n(r.shares), avgWatchS: n(r.avg_watch_s), skippedPct: null } });
  return posts.map((r) => {
    const postedAt = new Date(r.scheduled_for).toISOString();
    return {
      itemId: String(r.id),
      mediaId: String(r.media_id),
      title: (String(r.title ?? "").trim() || String(r.caption).split("\n")[0]!.trim() || "Untitled reel").slice(0, 100),
      caption: String(r.caption),
      postedAt,
      url: r.platform_post_url ?? null,
      trial: wasTrial(r.trial),
      refused: r.trial?.fellBack === true,
      durationS: n(r.duration_s),
      points: daily(all.get(String(r.id))!.map((x) => ({ ageH: (x.at - Date.parse(postedAt)) / HOUR, ...x.p }))),
    };
  });
}

/** One point a day, the later one winning; a value only the other source has is kept. */
export function daily(points: IgPoint[]): IgPoint[] {
  const out = new Map<number, IgPoint>();
  for (const p of points.filter((x) => x.ageH > 0 && x.views !== null).sort((a, b) => a.ageH - b.ageH)) {
    const day = Math.floor(p.ageH / 24);
    const had = out.get(day);
    out.set(day, had ? (Object.fromEntries(Object.entries(p).map(([k, v]) => [k, v ?? had[k as keyof IgPoint]])) as unknown as IgPoint) : p);
  }
  return [...out.values()];
}

/** The newest numbers; the share gone in the first 3 seconds comes from one source only, so its last known value counts. */
export function latest(p: Pick<IgPost, "points">): IgPoint | null {
  const last = p.points.at(-1);
  return last ? { ...last, skippedPct: last.skippedPct ?? p.points.findLast((x) => x.skippedPct !== null)?.skippedPct ?? null } : null;
}
/** Its numbers when it was about a day old: the only fair way to compare a new reel with older ones. */
export const dayOne = (p: Pick<IgPost, "points">): IgPoint | null => p.points.find((x) => x.ageH >= 20 && x.ageH < 48) ?? null;

export type Verdict = "waiting" | "none" | "early" | "strong" | "usual" | "weak";
export interface Judged {
  verdict: Verdict;
  /** Badge on the row; null = nothing to say yet. */
  label: string | null;
  text: string;
  /** Views after a day against the middle one of his others. */
  times: number | null;
  /** What the numbers point at, when they point at something. */
  hint: string | null;
}
/** Fewer than this many to compare with says nothing. */
export const COMPARE_MIN = 5;

export function judgePost(post: IgPost, others: readonly IgPost[], now: Date): Judged {
  const kind = post.trial ? "trial reel" : "reel";
  const say = (verdict: Verdict, label: string | null, text: string, times: number | null = null, hint: string | null = null): Judged => ({ verdict, label, text, times, hint });
  if (!post.points.length)
    return now.getTime() - Date.parse(post.postedAt) < 48 * HOUR
      ? say("waiting", "Waiting for numbers", "Instagram shows the first numbers about a day after posting.")
      : say("none", "No numbers", "Instagram hasn't sent any numbers for this one. You can still see them in the Instagram app.");
  const peers = others.filter((o) => o.itemId !== post.itemId && o.trial === post.trial);
  const usual = peers.flatMap((o) => dayOne(o)?.views ?? []);
  const mine = dayOne(post)?.views ?? null;
  const mid = usual.length >= COMPARE_MIN ? median(usual) : null;
  const skips = peers.flatMap((o) => latest(o)?.skippedPct ?? []);
  const midSkip = skips.length >= COMPARE_MIN ? median(skips) : null;
  const skip = latest(post)!.skippedPct;
  const hint = skip !== null && midSkip !== null && skip >= midSkip + 10 ? `More people than usual left in the first 3 seconds (${Math.round(skip)}%, usually ${Math.round(midSkip)}%). Try a different opening.` : null;
  if (mine === null || !mid) return say("early", null, mine === null ? "There are no numbers from its first day to compare." : `Too few ${kind}s to compare it with yet.`, null, hint);
  const times = Math.round((mine / mid) * 10) / 10;
  if (times >= 2) return say("strong", "Doing well", `${times}× the views of your usual ${kind} after a day.${post.trial ? " Share it with everyone in the Instagram app." : ""}`, times, hint);
  if (times <= 0.7) return say("weak", "Worth a new try", `Fewer views than your usual ${kind} after a day (${times}×). Worth a new try.`, times, hint);
  return say("usual", null, `About as many views as your usual ${kind} after a day (${times}×).`, times, hint);
}
