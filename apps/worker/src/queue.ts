import PgBoss from "pg-boss";

/** One queue name per concern. */
export const QUEUES = {
  health: "health-check",
  outboxTick: "outbox-tick",
  tokenHealth: "token-health",
  /** Every 10 min: TikTok posts past their time are looked up at Zernio (read-only, at most 3 times each); a refusal raises an alert. */
  tiktokVerify: "tiktok-verify",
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
  /** F28 Instagram catch-up: daily 04:10 creator-local (off unless settings.ig_catchup_auto); TikTok/YouTube drafts only. */
  igCatchup: "ig-catchup",
  /** F27 auto-edit: every minute, queued auto_edits one at a time (+ one "Learn from examples" request). */
  autoEdit: "auto-edit",
  /** F27 daily top-up: 03:30 creator-local, queues auto-pick edits while Review + Ready is short (settings.auto_edit_min_queue). */
  autoEditPlan: "auto-edit-plan",
  /** F30: hourly, drafts (only) more than 15 min past their time move to the next open slots; they stay drafts (settings.roll_past_drafts, default on). */
  rollPastDrafts: "roll-past-drafts",
  /** Daily 09:41 creator-local: one 'review-waiting' alert when edits wait in Review (or nothing was made in 2 days). */
  reviewNudge: "review-nudge",
} as const;

export function createQueue(databaseUrl: string): PgBoss {
  return new PgBoss({ connectionString: databaseUrl });
}
