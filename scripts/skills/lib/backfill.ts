// Cross-post backfill: which Instagram reels are not yet on YouTube / TikTok, and a paced plan to catch up.
// Pure functions only (no network, no DB): the CLI in scripts/skills/backfill.ts feeds them.
// Bias: when unsure, an IG reel is "check" (a human decides), never "missing". A wrong "missing" is a double post.

import { normalizeCaption, seriesOf, type SeriesInfo } from "../../../packages/core/src/series.js";
import { matchOne, seriesOrdered, similarity, seriesWordsOverlap, type SourcePost, type TargetPost, type Verdict } from "../../../packages/core/src/catchup.js";

export type Target = "youtube" | "tiktok";

// The post shapes and the matching rule moved to @autopilot/core (catchup.ts, F28) so the worker's Instagram catch-up
// uses the same code; re-exported so existing imports keep working.
export { matchOne, similarity, seriesWordsOverlap, type SourcePost, type TargetPost, type Verdict };

export interface Snapshot {
  takenAt: string;
  instagram: SourcePost[];
  youtube: TargetPost[];
  tiktok: TargetPost[];
  /** Oldest timestamp each target listing is known to cover; IG reels older than this are "check". */
  coverageFrom?: Partial<Record<Target, string>>;
}

export interface MatchResult {
  ig: SourcePost;
  series: SeriesInfo | null;
  verdict: Record<Target, Verdict>;
  matchedId: Partial<Record<Target, string>>;
  reason: Partial<Record<Target, string>>;
}

// "Day N" series detection moved to @autopilot/core (series.ts); re-exported so existing imports keep working.
export { seriesOf, type SeriesInfo };
export const normalize = normalizeCaption;

export function diff(s: Snapshot): MatchResult[] {
  const reels = [...s.instagram].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  return reels.map((ig) => {
    const out: MatchResult = { ig, series: seriesOf(ig.caption), verdict: { youtube: "check", tiktok: "check" }, matchedId: {}, reason: {} };
    for (const target of ["youtube", "tiktok"] as const) {
      const r = matchOne(ig, s[target], s.coverageFrom?.[target]);
      out.verdict[target] = r.verdict;
      if (r.id) out.matchedId[target] = r.id;
      out.reason[target] = r.reason;
    }
    return out;
  });
}

export interface Pace {
  /** Backfill posts per day per platform, on top of the regular plan. */
  perDay: Record<Target, number>;
}

export interface QueueEntry {
  ig: SourcePost;
  target: Target;
  /** 0-based day offset from the start date. */
  day: number;
  /** TikTok: the IG reel had licensed audio → send as an inbox draft, add the sound in-app. */
  tiktokDraft: boolean;
}

/**
 * Orders the missing posts per platform and assigns each a day.
 * - Oldest first; a series always goes in day-number order (Day 8 before Day 9 on every platform),
 *   so a lagging platform never shows an episode before the ones that come before it.
 * - Days fill in order (never back-filled), so the posting order is exactly the queue order.
 * - TikTok drafts (licensed-audio reels) are capped per day so pending drafts stay under TikTok's 5.
 */
export function buildQueue(results: MatchResult[], pace: Pace, opts: { maxTikTokDraftsPerDay?: number } = {}): QueueEntry[] {
  const maxDrafts = opts.maxTikTokDraftsPerDay ?? 3;
  const out: QueueEntry[] = [];
  for (const target of ["youtube", "tiktok"] as const) {
    // Oldest first; within a series, the episodes re-seated in day order on the slots the series already holds.
    const ordered = seriesOrdered(
      results.filter((r) => r.verdict[target] === "missing"),
      (r) => r.ig.timestamp,
      (r) => r.series,
    );
    const perDay = Math.max(1, pace.perDay[target]);
    const used: number[] = [];
    const drafts: number[] = [];
    let prev = 0; // monotonic: a later entry never lands on an earlier day than the one before it
    for (const r of ordered) {
      const draft = target === "tiktok" && !!r.ig.licensedAudio;
      let d = prev;
      while ((used[d] ?? 0) >= perDay || (draft && (drafts[d] ?? 0) >= maxDrafts)) d++;
      used[d] = (used[d] ?? 0) + 1;
      if (draft) drafts[d] = (drafts[d] ?? 0) + 1;
      prev = d;
      out.push({ ig: r.ig, target, day: d, tiktokDraft: draft });
    }
  }
  return out;
}

export interface Summary {
  reels: number;
  byTarget: Record<Target, Record<Verdict, number>>;
  daysToClear: Record<Target, number>;
  /** IG series whose newest episode is ahead of a platform's newest posted one. */
  seriesGaps: { key: string; target: Target; igLatest: number; targetLatest: number | null }[];
}

export function summarize(results: MatchResult[], queue: QueueEntry[]): Summary {
  const zero = (): Record<Verdict, number> => ({ posted: 0, missing: 0, check: 0 });
  const byTarget = { youtube: zero(), tiktok: zero() };
  for (const r of results) for (const t of ["youtube", "tiktok"] as const) byTarget[t][r.verdict[t]]++;
  const daysToClear = { youtube: 0, tiktok: 0 };
  for (const q of queue) daysToClear[q.target] = Math.max(daysToClear[q.target], q.day + 1);
  const seriesGaps: Summary["seriesGaps"] = [];
  const keys = [...new Set(results.filter((r) => r.series).map((r) => r.series!.key))];
  for (const key of keys) {
    const eps = results.filter((r) => r.series?.key === key);
    const igLatest = Math.max(...eps.map((r) => r.series!.day));
    for (const t of ["youtube", "tiktok"] as const) {
      const posted = eps.filter((r) => r.verdict[t] === "posted").map((r) => r.series!.day);
      const targetLatest = posted.length ? Math.max(...posted) : null;
      if (targetLatest === null || targetLatest < igLatest) seriesGaps.push({ key, target: t, igLatest, targetLatest });
    }
  }
  return { reels: results.length, byTarget, daysToClear, seriesGaps };
}

/** The markdown report a human reads (logs/, gitignored). Captions are the creator's own public text. */
export function formatReport(s: Snapshot, results: MatchResult[], queue: QueueEntry[], pace: Pace): string {
  const sum = summarize(results, queue);
  const L: string[] = [];
  L.push(`# Cross-post backfill: ${s.takenAt.slice(0, 10)}`, "");
  L.push(`${sum.reels} Instagram reels compared. Pace: YouTube +${pace.perDay.youtube}/day, TikTok +${pace.perDay.tiktok}/day on top of the regular plan.`, "");
  L.push("| | posted | missing | check | days to clear |", "|---|---|---|---|---|");
  for (const t of ["youtube", "tiktok"] as const) L.push(`| ${t} | ${sum.byTarget[t].posted} | ${sum.byTarget[t].missing} | ${sum.byTarget[t].check} | ${sum.daysToClear[t]} |`);
  if (sum.seriesGaps.length) {
    L.push("", "## Series gaps", "");
    for (const g of sum.seriesGaps) L.push(`- "${g.key}" on ${g.target}: Instagram is at day ${g.igLatest}, ${g.target} at ${g.targetLatest ?? "none"}. New episodes should wait on ${g.target} until the gap closes.`);
  }
  for (const v of ["check", "missing"] as const) {
    L.push("", `## ${v === "check" ? "Check by hand (could already be posted; never auto-scheduled)" : "Missing (queued below)"}`, "");
    L.push("| IG date | caption (first line) | YouTube | TikTok | link |", "|---|---|---|---|---|");
    for (const r of results.filter((x) => x.verdict.youtube === v || x.verdict.tiktok === v)) {
      const first = r.ig.caption.split("\n")[0]!.slice(0, 70).replace(/\|/g, "/");
      const cell = (t: Target) => (r.verdict[t] === v ? `${v}: ${r.reason[t]}` : r.verdict[t]);
      L.push(`| ${r.ig.timestamp.slice(0, 10)} | ${first}${r.ig.licensedAudio ? " 🎵" : ""} | ${cell("youtube")} | ${cell("tiktok")} | ${r.ig.permalink ?? ""} |`);
    }
  }
  L.push("", "🎵 = the IG version used licensed audio: YouTube gets the master with its original audio; TikTok goes as an inbox draft so the sound is added in the app.");
  L.push("", "## Queue (day offset → platform → reel)", "");
  for (const q of [...queue].sort((a, b) => a.day - b.day || a.target.localeCompare(b.target))) {
    L.push(`- day ${q.day + 1} · ${q.target}${q.tiktokDraft ? " (draft)" : ""} · ${q.ig.timestamp.slice(0, 10)} · ${q.ig.caption.split("\n")[0]!.slice(0, 60)}`);
  }
  return L.join("\n") + "\n";
}
