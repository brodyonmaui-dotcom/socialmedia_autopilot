// Jobs that no longer exist. pg-boss keeps a cron schedule in the database until it's told to stop, so a removed job
// would go on filling a queue nobody empties. Runs at every start; the second time there is nothing left to do.
// The empty queue itself stays: pg-boss clears its old entries by itself, and nothing here deletes anything.
import type { Pool } from "pg";

/** The Studio export (the in-app editor, removed 2026-12-22). */
export const RETIRED_JOBS = ["media-reel-tick"] as const;

export async function retireOldJobs(boss: { unschedule(name: string): Promise<unknown> }, db: Pick<Pool, "query">, log: (line: string) => void = (l) => console.log(l)): Promise<void> {
  try {
    for (const name of RETIRED_JOBS) await boss.unschedule(name);
    // An export that was still waiting will never run: say so, instead of holding its clips forever.
    await db.query(`update media_edits set status = 'failed', finished_at = now(), error = 'Studio was removed before this was made.' where kind = 'studio' and status in ('queued','running')`);
  } catch (err) {
    log(`[retired] cleanup skipped: ${err instanceof Error ? err.name : "error"}`); // never stops the worker
  }
}
