import PgBoss from "pg-boss";

/** One queue name per concern. */
export const QUEUES = {
  health: "health-check",
  outboxTick: "outbox-tick",
  tokenHealth: "token-health",
  engagementPoll: "engagement-poll",
  engagementTriage: "engagement-triage",
  engagementSend: "engagement-send",
  dmPoll: "dm-poll",
  alertPush: "alert-push",
  weeklyDraft: "weekly-draft",
  dailyInstagram: "daily-instagram",
  /** Studio export: one queued media_edits row per minute. The value keeps the old "media-reel" name: the existing pg-boss cron schedule row uses it. */
  studioRender: "media-reel-tick",
  /** F23 browser upload: one 'uploaded' uploads row per minute → strip → Library. */
  mediaIngest: "media-ingest-tick",
} as const;

export function createQueue(databaseUrl: string): PgBoss {
  return new PgBoss({ connectionString: databaseUrl });
}
