/** What worked on the creator's own accounts, short enough for an editing session to read every time. Own posts only. */
import { accountEngagementRate, buildFindings, FINDING_SETTLED_DAYS, hookText, loadAccountPosts, median, selectFindings, type AccountPostRecord } from "@autopilot/analytics";
import type { Queryable } from "../uploads/data.js";

export const PERFORMANCE_DAYS = 180;
const BEST = 5;
const FINDINGS = 6;

export interface BestPost {
  /** The app's video, when it's one the app knows (a session can look at it); null = posted by hand. */
  mediaId: string | null;
  hook: string;
  day: string;
  durationS: number | null;
  views: number;
  /** Views against the middle post of that platform. */
  timesMedian: number | null;
  /** Likes, comments, shares and saves per 100 views. */
  engagementPct: number | null;
  shares: number | null;
  saves: number | null;
  avgWatchS: number | null;
  /** Percent of first views that were gone within 3 seconds (Instagram, posts the app made). Lower = a better opening. */
  skippedPct: number | null;
}
export interface PerformanceView {
  days: number;
  platforms: Array<{ platform: string; posts: number; medianViews: number; best: BestPost[] }>;
  /** "Instagram: clips under 15 s got 1.8× the median views (n = 14 vs 22)." */
  findings: string[];
}
const r1 = (n: number) => Math.round(n * 10) / 10;

/** Skip rate per calendar item; only what the app posted has one. */
export type SkipRates = ReadonlyMap<string, number>;
const skipped = (p: AccountPostRecord, skips: SkipRates) => (p.batchItemId ? (skips.get(p.batchItemId) ?? null) : null);

export function performanceView(posts: AccountPostRecord[], opts: { days: number; timeZone?: string; skips?: SkipRates; now?: Date }): PerformanceView {
  const seen = posts.filter((p) => p.metrics?.views != null);
  const settled = (opts.now ?? new Date()).getTime() - FINDING_SETTLED_DAYS * 86_400_000;
  const platforms = [...new Set(seen.map((p) => p.platform))].sort().map((platform) => {
    const mine = seen.filter((p) => p.platform === platform);
    const done = mine.filter((p) => Date.parse(p.publishedAt) <= settled);
    const mid = median((done.length ? done : mine).map((p) => p.metrics!.views!)) ?? 0;
    const best = [...mine]
      .sort((a, b) => b.metrics!.views! - a.metrics!.views!)
      .slice(0, BEST)
      .map((p): BestPost => {
        const er = accountEngagementRate(p.metrics);
        return {
          mediaId: p.mediaId,
          hook: hookText(p).slice(0, 90),
          day: p.publishedAt.slice(0, 10),
          durationS: p.durationS == null ? null : r1(p.durationS),
          views: p.metrics!.views!,
          timesMedian: mid > 0 ? r1(p.metrics!.views! / mid) : null,
          engagementPct: er == null ? null : r1(er * 100),
          shares: p.metrics!.shares,
          saves: p.metrics!.saves,
          avgWatchS: p.metrics!.avgWatchS == null ? null : r1(p.metrics!.avgWatchS),
          skippedPct: skipped(p, opts.skips ?? new Map()),
        };
      });
    return { platform, posts: mine.length, medianViews: Math.round(mid), best };
  });
  const findings = selectFindings(buildFindings(posts, { timeZone: opts.timeZone ?? "UTC", now: opts.now }), FINDINGS)
    .filter((f) => f.status === "ok")
    .map((f) => f.text);
  return { days: opts.days, platforms, findings };
}

export async function loadPerformance(db: Queryable, opts: { timeZone?: string; now?: Date }): Promise<{ view: PerformanceView; posts: AccountPostRecord[]; skips: SkipRates }> {
  const posts = await loadAccountPosts(db as never, { since: new Date((opts.now ?? new Date()).getTime() - PERFORMANCE_DAYS * 86_400_000) });
  const items = posts.flatMap((p) => (p.platform === "instagram" && p.batchItemId ? [p.batchItemId] : []));
  const { rows } = items.length
    ? await db.query(`select distinct on (batch_item_id) batch_item_id, metrics->>'skipRate' as skip from post_metrics where batch_item_id = any($1::uuid[]) and jsonb_typeof(metrics->'skipRate') = 'number' order by batch_item_id, captured_at desc`, [items])
    : { rows: [] };
  const skips = new Map((rows as Array<{ batch_item_id: string; skip: string }>).map((r) => [r.batch_item_id, Math.round(Number(r.skip))]));
  return { view: performanceView(posts, { days: PERFORMANCE_DAYS, timeZone: opts.timeZone, skips, now: opts.now }), posts, skips };
}

export interface VideoResult {
  platform: string;
  views: number | null;
  likes: number | null;
  shares: number | null;
  saves: number | null;
  avgWatchS: number | null;
  skippedPct: number | null;
}
/** How one video of the app did, per platform it went out on. */
export const resultsFor = (posts: AccountPostRecord[], mediaId: string | null, skips: SkipRates = new Map()): VideoResult[] =>
  mediaId
    ? posts
        .filter((p) => p.mediaId === mediaId && p.metrics)
        .map((p) => ({ platform: p.platform, views: p.metrics!.views, likes: p.metrics!.likes, shares: p.metrics!.shares, saves: p.metrics!.saves, avgWatchS: p.metrics!.avgWatchS == null ? null : r1(p.metrics!.avgWatchS), skippedPct: skipped(p, skips) }))
    : [];
