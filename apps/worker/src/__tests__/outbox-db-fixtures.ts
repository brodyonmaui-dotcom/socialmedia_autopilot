import pg from "pg";
import { OUTBOX_LOCK_KEY } from "../jobs/outbox.js";

/**
 * Shared by the outbox db tests (outbox-*.db.test.ts, heartbeat.db.test.ts). vitest runs test files in parallel
 * against one dev DB, so nothing here may depend on what another file is doing at the same time.
 */

interface Queryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

/**
 * The file's own clip, found or created by a fixed content_hash (`test-<key>`), so re-runs reuse it.
 *
 * Why not "the oldest clip with an r2_key": the outbox's F26 duplicate check (duplicateHold → recentVideoUse) holds a
 * due post when the same clip already went out on that platform within 90 days, so a post another file published of a
 * shared clip holds this file's post. And a clip that went out is filed `posted` (migration 0019), after which no new
 * post of it can be scheduled (`clip-locked`); on an unseeded DB the oldest clip can even be another test's clip.
 *
 * Archived, like the F11 and duplicate-guard fixtures, so no library job or picker takes it; its file name is unique
 * (the duplicate check also matches by name). Healed to lifecycle `new`: a post an earlier run (or an earlier test in
 * this file) published left it `posted`. So call it AFTER rejecting the file's fixture rows, and before arming rows.
 * Armed rows must be pointed at it (`media_id`): rows reused from earlier runs may still name another clip.
 */
export async function fixtureClip(db: Queryable, key: string): Promise<string> {
  const hash = `test-${key}`;
  const { rows } = await db.query(
    `insert into media (content_hash, source_path, r2_key, duration_s, width, height, pillar, status) values ($1, $2, $3, 14, 1080, 1920, 'gym', 'archived')
     on conflict (content_hash) do update set status = 'archived', lifecycle = 'new', lifecycle_at = now(), updated_at = now() returning id`,
    [hash, `${hash}-fixture.mp4`, `library/${hash}.mp4`],
  );
  return rows[0].id as string;
}

/** Test-only advisory key ("7e57" + F13): never taken by the worker, only by tests that need the tick lock to themselves. */
export const OUTBOX_TICK_SLOT_KEY = 0x7e570f13;

/** Sessions holding OUTBOX_LOCK_KEY right now (pg_try_advisory_lock(bigint) shows as classid 0, objid key, objsubid 1). */
export async function outboxLockHolders(db: Queryable): Promise<number> {
  const { rows } = await db.query("select count(*)::int as n from pg_locks where locktype = 'advisory' and classid = 0 and objid = $1 and objsubid = 1", [OUTBOX_LOCK_KEY]);
  return rows[0].n as number;
}

/**
 * Exclusive use of the real outbox tick lock for one test. runOutboxWith takes OUTBOX_LOCK_KEY (pg_try_advisory_lock,
 * never waits) whenever its pool exposes connect(), and a tick that finds it taken is skipped with the zero result.
 * A test that needs its own tick to actually get the lock, or asserts who holds it, takes this slot first: it waits
 * (blocking advisory lock on OUTBOX_TICK_SLOT_KEY, on its own connection) until no other such test runs, then until no
 * session holds OUTBOX_LOCK_KEY (a tick in flight, e.g. a dev worker's), and keeps the slot until `release()`.
 * Every db test whose tick goes through a pool WITH connect() must hold the slot around it; ticks on a pool without
 * connect() (most outbox db tests) never touch the lock and don't need it.
 */
export async function takeOutboxTickSlot(url: string, waitMs = 8_000): Promise<{ release(): Promise<void> }> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("select pg_advisory_lock($1)", [OUTBOX_TICK_SLOT_KEY]);
    const deadline = Date.now() + waitMs;
    while ((await outboxLockHolders(client)) > 0) {
      if (Date.now() > deadline) throw new Error(`another session has held the outbox tick lock (${OUTBOX_LOCK_KEY}) for over ${waitMs} ms (a running worker on this DB?)`);
      await new Promise((r) => setTimeout(r, 25));
    }
  } catch (err) {
    await client.end(); // ending the session drops the slot with it
    throw err;
  }
  return {
    async release() {
      await client.end(); // ends the session, which releases the slot (session advisory lock)
    },
  };
}
