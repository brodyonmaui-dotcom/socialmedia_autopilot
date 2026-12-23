import { createInstagramMetricsSource, dueAge, loadPublishedForIngest, orderForIngest, safeErrorMessage, writeSnapshot, type FetchLike, type MetricsSource, type PublishedPost } from "@autopilot/analytics";
import type { AnalyticsSourcesEnv } from "./account-ingest.js";
import type { OutboxPool } from "./outbox.js";

/**
 * The numbers of every Instagram post the app made, 1, 2, 3, 7 and 28 days after it went out (post_metrics). Asked per
 * post, by its id: a trial reel may not be in the account's own list of posts, which is all account-ingest reads. Also
 * the only place that gets the share of people gone in the first 3 seconds. Read-only on Instagram.
 */
export const POST_NUMBERS_QUEUE = "post-numbers";
export const POST_NUMBERS_CRON = "23 * * * *";
const LOOKBACK_MS = 35 * 86_400_000;
/** Posts per run; nine small requests each. The rest wait for the next hour. */
const PER_RUN = 12;
/** Instagram doesn't answer for this post (deleted, or no numbers for trial reels): enough for this checkpoint. */
const TRIES = 6;

type Boss = { createQueue(n: string): Promise<unknown>; work(n: string, f: () => Promise<void>): Promise<unknown>; schedule(n: string, cron: string): Promise<unknown> };

export async function runPostNumbersOnce(pool: Pick<OutboxPool, "query">, source: MetricsSource, o: { now?: Date; log?: (l: string) => void; tries?: Map<string, number> } = {}): Promise<{ captured: number; failed: number }> {
  const now = o.now ?? new Date();
  const log = o.log ?? console.log;
  const tries = o.tries ?? new Map<string, number>();
  const key = (p: PublishedPost) => `${p.batchItemId}:${dueAge(p, now)}`;
  const posts = (await loadPublishedForIngest(pool, new Date(now.getTime() - LOOKBACK_MS))).filter((p) => p.platform === "instagram" && (tries.get(key(p)) ?? 0) < TRIES);
  let captured = 0;
  let failed = 0;
  let last = "";
  for (const p of orderForIngest(posts, now, PER_RUN)) {
    try {
      const metrics = await source.fetch(p.platformPostId);
      await writeSnapshot(pool, { batchItemId: p.batchItemId, ageHours: dueAge(p, now)!, metrics });
      captured++;
    } catch (err) {
      failed++;
      last = safeErrorMessage(err);
      tries.set(key(p), (tries.get(key(p)) ?? 0) + 1);
    }
  }
  if (captured || failed) log(`[numbers] instagram: ${captured} posts read${failed ? `, ${failed} without an answer (${last})` : ""}`);
  return { captured, failed };
}

export async function registerPostNumbersJob(boss: Boss, pool: OutboxPool, cfg: AnalyticsSourcesEnv): Promise<void> {
  const ig = cfg.instagram;
  if (!ig) return console.log("[numbers] off: Instagram isn't connected");
  const source = createInstagramMetricsSource({ accessToken: ig.accessToken, graphVersion: ig.graphVersion, fetch: fetch as FetchLike });
  const tries = new Map<string, number>();
  await boss.createQueue(POST_NUMBERS_QUEUE);
  await boss.work(POST_NUMBERS_QUEUE, async () => {
    await runPostNumbersOnce(pool, source, { tries });
  });
  await boss.schedule(POST_NUMBERS_QUEUE, POST_NUMBERS_CRON);
}
