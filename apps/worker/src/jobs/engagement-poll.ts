// Engagement poll (F3): fetch recent comments per platform into `comments`. Read-only on the platforms.
import { redactSecrets, type CommentSource, type EngagementPlatform } from "@autopilot/engagement";
import type { OutboxPool } from "./outbox.js";
import { PgEngagementStore, type EngagementJobStore, type StalePollStore } from "./engagement-store.js";

export const ENGAGEMENT_PLATFORMS: readonly EngagementPlatform[] = ["instagram", "youtube", "tiktok"];
const DEFAULT_POLL_MIN = 15; // platforms without a pollMinutes entry (TikTok)
/** No good poll for this long while the worker is up → one 'comments-stale' alert. */
export const COMMENTS_STALE_HOURS = 6;
const WORKER_STARTED_AT = new Date();
const NAMES: Record<EngagementPlatform, string> = { instagram: "Instagram", youtube: "YouTube", tiktok: "TikTok" };

export type PollStore = Pick<EngagementJobStore, "loadSettings" | "getCursor" | "setCursor" | "upsertComments"> & Partial<StalePollStore>;
export type PollOutcome = { fetched: number; inserted: number } | { error: string } | { skipped: string };
export type PollResult = Partial<Record<EngagementPlatform, PollOutcome>>;

/** The alert line: what stopped and the last reason, short. */
export function commentsStaleMessage(platform: EngagementPlatform, reason: string): string {
  const why = reason.replace(/\s+/g, " ").trim().replace(/\.$/, "");
  return `${NAMES[platform]} comments haven't been read for ${COMMENTS_STALE_HOURS} hours or more, so new ones don't show in your Inbox. Check them in the app. Last reason: ${why.length > 160 ? `${why.slice(0, 159)}…` : why}.`;
}

const errMessage = (err: unknown): string => redactSecrets((err as Error | undefined)?.message ?? String(err));

/** Pure part: one pass over the platforms with a store. One platform failing never stops the others. */
export async function runEngagementPollWith(
  store: PollStore,
  sources: Map<EngagementPlatform, CommentSource>,
  log: (line: string) => void = console.log,
  now: Date = new Date(),
  startedAt: Date = WORKER_STARTED_AT,
): Promise<PollResult> {
  const settings = await store.loadSettings();
  const out: PollResult = {};
  for (const p of ENGAGEMENT_PLATFORMS) {
    const source = sources.get(p);
    if (settings.mode[p] === "off" || !source) continue;
    let lastGood: Date | null | undefined; // undefined = the cursor couldn't be read
    let everyMin = DEFAULT_POLL_MIN;
    // Downtime isn't the platform's fault: the hours count from the last good poll or the worker's start, whichever is later.
    const failedPoll = async (reason: string) => {
      if (source.placeholder || lastGood === undefined || !store.raiseCommentsStale) return;
      const quietMs = now.getTime() - Math.max(lastGood?.getTime() ?? 0, startedAt.getTime());
      if (quietMs < Math.max(COMMENTS_STALE_HOURS * 3_600_000, 2 * everyMin * 60_000)) return;
      try {
        if (await store.raiseCommentsStale(p, commentsStaleMessage(p, reason), lastGood, now)) log(`[engage] poll ${p}: no good poll for ${COMMENTS_STALE_HOURS}+ h, alert raised`);
      } catch (err) {
        log(`[engage] poll ${p}: could not raise the alert: ${errMessage(err)}`);
      }
    };
    try {
      const prev = await store.getCursor(p);
      lastGood = prev?.polledAt ?? null;
      everyMin = (settings.pollMinutes as Partial<Record<EngagementPlatform, number>>)[p] ?? DEFAULT_POLL_MIN;
      if (prev?.polledAt && now.getTime() - prev.polledAt.getTime() < everyMin * 60_000) {
        out[p] = { skipped: "not due" };
        continue;
      }
      const { comments, cursor, unavailable } = await source.fetchRecent(prev?.cursor ?? null);
      if (unavailable) {
        out[p] = { skipped: "unavailable" }; // the cursor stays put: this wasn't a good poll
        await failedPoll(unavailable);
        continue;
      }
      const inserted = await store.upsertComments(comments, now);
      await store.setCursor(p, cursor, now);
      await store.resolveCommentsStale?.(p, now);
      out[p] = { fetched: comments.length, inserted };
      if (comments.length) log(`[engage] poll ${p}: fetched ${comments.length} · new ${inserted}`);
    } catch (err) {
      const message = errMessage(err);
      out[p] = { error: message };
      log(`[engage] poll ${p} FAILED: ${message}`);
      await failedPoll(message);
    }
  }
  return out;
}

export async function runEngagementPollOnce(
  pool: OutboxPool,
  sources: Map<EngagementPlatform, CommentSource>,
  log: (line: string) => void = console.log,
  now: Date = new Date(),
): Promise<PollResult> {
  return runEngagementPollWith(new PgEngagementStore(pool), sources, log, now);
}
