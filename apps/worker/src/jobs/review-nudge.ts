/**
 * Review nudge (2026-12-08). Auto-edits land in Review and post only after the creator taps Approve & schedule, but
 * nothing told them edits were waiting: the 'ready-for-approval' push lost its only writer when the editor render path
 * was pruned (S1.5), and the 03:30 top-up only logs a line. Result: a week with almost nothing posted.
 *
 * Once a day, mid-morning creator-local (never at 03:30 with the top-up: pushes have no quiet hours), one
 * 'review-waiting' alert (pushed by default):
 *  - edits waiting in Review: how many, how old the oldest is, and that nothing posts until they're approved;
 *  - none waiting and none made for 2 days: why, and what to do: the edits failed (make them again), Claude makes the
 *    edits now (EDITOR_API_TOKEN set turns the nightly top-up off: ask Claude), or there is nothing new to edit (upload).
 * At most one per 20 h. Counts only (no titles, captions or places). Never approves, schedules or makes anything.
 * Own tables only, so it runs in dry-run too. No zone → not scheduled.
 */
import { SENT_BACK_SQL } from "@autopilot/core";
import { QUEUES } from "../queue.js";
import { closeOlderAlerts } from "./media-common.js";
import type { CronBoss, Queryable } from "./weekly-draft.js";

export const REVIEW_NUDGE_CRON = "41 9 * * *"; // 09:41 creator-local (pg-boss `tz`)
export const REVIEW_NUDGE_NO_TZ_LINE = "[review-nudge] TZ_CREATOR not set: the review nudge is not scheduled";
/** Nothing made in this long (and nothing waiting) = say what feeds the pipeline. */
export const REVIEW_IDLE_HOURS = 48;

export interface ReviewState {
  /** Finished edits waiting in Review for the creator (not the ones sent back with Redo). */
  waiting: number;
  /** Whole days since the oldest of them landed (0 = today). */
  oldestDays: number;
  /** Non-failed edit requests in the last REVIEW_IDLE_HOURS, or queued/running now (a redo parked for Claude isn't being made). */
  madeRecently: number;
  /** Edit requests of the last REVIEW_IDLE_HOURS that failed. */
  failedRecently: number;
  /** EDITOR_API_TOKEN is set: Claude makes the edits, the nightly top-up stands down (auto-edit.ts). */
  cloudEditor: boolean;
}

/** The alert line, or null when there is nothing to say. */
export function reviewNudgeMessage(s: ReviewState): string | null {
  if (s.waiting > 0) {
    const n = s.waiting === 1 ? "1 edit is" : `${s.waiting} edits are`;
    const age = s.oldestDays >= 2 ? ` (the oldest for ${s.oldestDays} days)` : s.oldestDays === 1 ? " (the oldest since yesterday)" : "";
    return `${n} waiting in Review${age}. Nothing posts until you tap Approve & schedule; Discard the ones you don't want.`;
  }
  if (s.madeRecently > 0) return null;
  const failed = s.failedRecently === 1 ? "the one that was started failed" : `the ${s.failedRecently} that were started failed`;
  const head = s.failedRecently > 0 ? `No new edits in 2 days: ${failed}.` : "No new edits in 2 days and none waiting in Review.";
  if (s.cloudEditor) return `${head} Claude makes your edits now and the nightly automatic ones are off: open Review → Make an edit and say what you want, or upload new clips.`;
  if (s.failedRecently > 0) return `${head} Open Review → Make an edit to try again.`;
  return `${head} Upload your latest gym clips (Library → Upload), or open Review → Make an edit.`;
}

export const REVIEW_STATE_SQL = `
  select (select count(*) from media m where m.role = 'final' and m.lifecycle = 'review' and m.status <> 'archived' and not ${SENT_BACK_SQL("m")})::int as waiting,
         coalesce((select floor(extract(epoch from (now() - min(m.lifecycle_at))) / 86400) from media m
                    where m.role = 'final' and m.lifecycle = 'review' and m.status <> 'archived' and not ${SENT_BACK_SQL("m")}), 0)::int as oldest_days,
         (select count(*) from auto_edits
           where not (status = 'queued' and origin = 'cloud-redo')
             and (status in ('queued', 'running')
              or (status <> 'failed' and requested_at > now() - make_interval(hours => $1::int))))::int as made_recently,
         (select count(*) from auto_edits
           where status = 'failed' and feedback_parsed->>'cancelled' is null and requested_at > now() - make_interval(hours => $1::int))::int as failed_recently`;

export interface ReviewNudgeResult {
  state: ReviewState;
  message: string | null;
  alertRaised: boolean;
}

export async function runReviewNudgeOnce(db: Queryable, opts: { now?: Date; log?: (l: string) => void; cloudEditor?: boolean } = {}): Promise<ReviewNudgeResult> {
  const log = opts.log ?? ((l: string) => console.log(l));
  const r = (await db.query(REVIEW_STATE_SQL, [REVIEW_IDLE_HOURS])).rows[0] as { waiting: number; oldest_days: number; made_recently: number; failed_recently: number } | undefined;
  const state: ReviewState = {
    waiting: Number(r?.waiting ?? 0),
    oldestDays: Number(r?.oldest_days ?? 0),
    madeRecently: Number(r?.made_recently ?? 0),
    failedRecently: Number(r?.failed_recently ?? 0),
    cloudEditor: opts.cloudEditor === true,
  };
  const message = reviewNudgeMessage(state);
  let alertRaised = false;
  if (message) {
    // batch_item_id null (unique (kind, batch_item_id) treats NULLs as distinct): the 20 h guard keeps it to one a day.
    const ins = await db.query(
      `insert into alerts (kind, batch_item_id, platform, message, created_at)
       select 'review-waiting', null, 'all', $1, $2
        where not exists (select 1 from alerts where kind = 'review-waiting' and created_at > $2::timestamptz - interval '20 hours')
       returning id`,
      [message, (opts.now ?? new Date()).toISOString()],
    );
    alertRaised = ins.rows.length === 1;
    if (alertRaised) await closeOlderAlerts(db, "review-waiting", ins.rows[0]!.id as string);
  }
  log(`[review-nudge] waiting=${state.waiting} oldest=${state.oldestDays}d made48h=${state.madeRecently} failed48h=${state.failedRecently} alert=${alertRaised ? "raised" : message ? "already today" : "none"}`);
  return { state, message, alertRaised };
}

export async function registerReviewNudgeJob(boss: CronBoss, db: Queryable, timeZone: string | undefined, log: (l: string) => void = console.log): Promise<boolean> {
  if (!timeZone) {
    log(REVIEW_NUDGE_NO_TZ_LINE);
    return false;
  }
  await boss.createQueue(QUEUES.reviewNudge);
  await boss.work(QUEUES.reviewNudge, async () => await runReviewNudgeOnce(db, { log, cloudEditor: !!process.env.EDITOR_API_TOKEN?.trim() })); // stored as the pg-boss job output
  await boss.schedule(QUEUES.reviewNudge, REVIEW_NUDGE_CRON, {}, { tz: timeZone });
  return true;
}
