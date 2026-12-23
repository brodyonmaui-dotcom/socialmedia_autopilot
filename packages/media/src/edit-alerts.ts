/** The "New edit ready" alert (kind 'edit-ready', pushed to the phone): raised as an edit lands in Review, closed once it's dealt with. */
import { SENT_BACK_SQL } from "@autopilot/core";
import type { AutoEditDb } from "./sessions.js";

/**
 * Call inside the transaction that finishes the edit: created_at then equals auto_edits.finished_at (both now()),
 * which is how closeEditAlerts finds the video. `title` is a linted title, or null for an edit the app made itself.
 * "fix" = Claude corrected an edit he hadn't decided on, after his words about another one.
 */
export async function raiseEditReady(q: AutoEditDb, title: string | null, kind: "new" | "redo" | "fix"): Promise<void> {
  const what = title?.trim() ? `“${title.trim()}”` : null;
  const message =
    kind === "redo" ? (what ? `Your new version of ${what} is in Review.` : "The new version you asked for is in Review.")
    : kind === "fix" ? `Claude used your feedback on ${what ?? "another edit"} too. It's in Review.`
    : what ? `${what} is in Review.` : "A new edit is in Review.";
  await q.query(`insert into alerts (kind, batch_item_id, platform, message, created_at) values ('edit-ready', null, 'all', $1, now())`, [message.slice(0, 200)]);
}

/** Closes 'edit-ready' alerts whose video isn't waiting for him any more (approved, discarded, or sent back with Redo). */
export async function closeEditAlerts(db: AutoEditDb): Promise<void> {
  await db.query(
    `update alerts a set acknowledged_at = now()
      where a.kind = 'edit-ready' and a.acknowledged_at is null and not exists (
        select 1 from auto_edits e join media m on m.id = e.result_media_id
         where e.finished_at = a.created_at and m.lifecycle = 'review' and not ${SENT_BACK_SQL("m")})`,
  );
  // The daily "edits are waiting" reminder goes with the last of them.
  await db.query(
    `update alerts set acknowledged_at = now()
      where kind = 'review-waiting' and acknowledged_at is null and message not like 'No new edits%' and not exists (
        select 1 from media m where m.lifecycle = 'review' and m.role = 'final' and m.status <> 'archived' and not ${SENT_BACK_SQL("m")})`,
  );
}
