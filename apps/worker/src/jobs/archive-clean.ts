// Once a day: the files of videos archived 7 days ago leave storage (packages/media/src/archive-clean.ts has the rules).
// Only after the creator's own first "Remove them now" on Library → Archived; until then this does nothing.
import { autoRemoveOn, KEEP_ARCHIVED_DAYS, removeArchivedFiles } from "@autopilot/media/src/archive-clean.js";
import type { MultipartStorage } from "@autopilot/media";
import type PgBoss from "pg-boss";
import type { Queryable } from "./media-common.js";

export const ARCHIVE_CLEAN_QUEUE = "archive-clean";

export async function runArchiveCleanOnce(d: { db: Queryable; storage: Pick<MultipartStorage, "deleteObject"> | null }): Promise<{ removed: number; failed: number } | null> {
  if (!d.storage || !(await autoRemoveOn(d.db))) return null;
  return removeArchivedFiles(d.db, d.storage, { olderThanDays: KEEP_ARCHIVED_DAYS });
}

export async function registerArchiveCleanJob(boss: PgBoss, d: Parameters<typeof runArchiveCleanOnce>[0]): Promise<void> {
  await boss.createQueue(ARCHIVE_CLEAN_QUEUE);
  await boss.work(ARCHIVE_CLEAN_QUEUE, { batchSize: 1 }, async () => {
    const r = await runArchiveCleanOnce(d);
    if (r?.removed || r?.failed) console.log(`[archive-clean] ${r.removed} archived video(s) removed from storage${r.failed ? `, ${r.failed} refused (tried again tomorrow)` : ""}`);
  });
  await boss.schedule(ARCHIVE_CLEAN_QUEUE, "41 10 * * *", undefined, { singletonKey: "archive-clean", retryLimit: 0 });
}
