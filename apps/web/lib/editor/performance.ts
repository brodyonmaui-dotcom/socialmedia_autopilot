/** What worked on the creator's own accounts, short enough for an editing session to read every time. Own posts only. */
import { accountEngagementRate, buildFindings, hookText, loadAccountPosts, median, selectFindings, type AccountPostRecord } from "@autopilot/analytics";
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
}
export interface PerformanceView {
  days: number;
  platforms: Array<{ platform: string; posts: number; medianViews: number; best: BestPost[] }>;
  /** "Instagram: clips under 15 s got 1.8× the median views (n = 14 vs 22)." */
  findings: string[];
}
const r1 = (n: number) => Math.round(n * 10) / 10;

export function performanceView(posts: AccountPostRecord[], opts: { days: number; timeZone?: string }): PerformanceView {
  const seen = posts.filter((p) => p.metrics?.views != null);
  const platforms = [...new Set(seen.map((p) => p.platform))].sort().map((platform) => {
    const mine = seen.filter((p) => p.platform === platform);
    const mid = median(mine.map((p) => p.metrics!.views!)) ?? 0;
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
        };
      });
    return { platform, posts: mine.length, medianViews: Math.round(mid), best };
  });
  const findings = selectFindings(buildFindings(posts, { timeZone: opts.timeZone ?? "UTC" }), FINDINGS)
    .filter((f) => f.status === "ok")
    .map((f) => f.text);
  return { days: opts.days, platforms, findings };
}

export async function loadPerformance(db: Queryable, opts: { timeZone?: string; now?: Date }): Promise<{ view: PerformanceView; posts: AccountPostRecord[] }> {
  const posts = await loadAccountPosts(db as never, { since: new Date((opts.now ?? new Date()).getTime() - PERFORMANCE_DAYS * 86_400_000) });
  return { view: performanceView(posts, { days: PERFORMANCE_DAYS, timeZone: opts.timeZone }), posts };
}

/** How one video of the app did, per platform it went out on. */
export const resultsFor = (posts: AccountPostRecord[], mediaId: string | null): Array<{ platform: string; views: number | null; likes: number | null; shares: number | null; saves: number | null }> =>
  mediaId ? posts.filter((p) => p.mediaId === mediaId && p.metrics).map((p) => ({ platform: p.platform, views: p.metrics!.views, likes: p.metrics!.likes, shares: p.metrics!.shares, saves: p.metrics!.saves })) : [];
