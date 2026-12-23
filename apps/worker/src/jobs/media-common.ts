// Small helpers shared by the worker's media jobs (media-ingest, media-fingerprint, auto-edit).
export interface Queryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

export type { MediaStorage } from "@autopilot/media";

/** One open 'config' alert per message (same not-exists dedupe as the outbox's config alert). */
export async function raiseMediaConfigAlert(db: Queryable, message: string, now: Date = new Date()): Promise<boolean> {
  const { rows } = await db.query(
    `insert into alerts (kind, batch_item_id, platform, message, created_at)
     select 'config', null, 'all', $1, $2
      where not exists (select 1 from alerts where kind = 'config' and acknowledged_at is null and message = $1)
     returning id`,
    [message, now.toISOString()],
  );
  return rows.length === 1;
}

/** A repeating notice (one per run) says only what's true now: the newest closes the older open ones of its kind. */
export async function closeOlderAlerts(db: Queryable, kind: "drafts-rolled" | "review-waiting" | "batch-ready", keepId: string): Promise<void> {
  await db.query(`update alerts set acknowledged_at = now() where kind = $1 and id <> $2 and acknowledged_at is null`, [kind, keepId]);
}

type TxDb = Queryable & { connect?: () => Promise<Queryable & { release(): void }>; release?: () => void };

/**
 * Runs `fn` in one transaction: on a pool, a checked-out client with begin/commit; on a client that's already
 * checked out (the db tests' outer transaction), a savepoint. Rolls back and rethrows on any error.
 */
export async function inTransaction<T>(db: Queryable, fn: (q: Queryable) => Promise<T>): Promise<T> {
  const d = db as TxDb;
  if (typeof d.release === "function" || typeof d.connect !== "function") {
    await db.query("savepoint auto_edit_tx");
    try {
      const r = await fn(db);
      await db.query("release savepoint auto_edit_tx");
      return r;
    } catch (err) {
      await db.query("rollback to savepoint auto_edit_tx").catch(() => {});
      throw err;
    }
  }
  const c = await d.connect();
  try {
    await c.query("begin");
    const r = await fn(c);
    await c.query("commit");
    return r;
  } catch (err) {
    await c.query("rollback").catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}
