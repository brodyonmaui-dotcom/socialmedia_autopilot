import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { markAsExample } from "@autopilot/media";

/**
 * "Mark as style example" against a post added for the same clip at the same moment (dev DB, migrated through 0025;
 * committed rows with fresh ids, like lifecycle.db.test.ts, since two transactions must see each other). Each test
 * holds one side open, waits until the other is really queued behind its lock (pg_blocking_pids), then commits:
 * no timing guesses. Either order ends with the clip archived as an example and no pending post on it.
 */
const url = process.env.DATABASE_URL;

describe.skipIf(!url)("Mark as style example vs a post added at the same moment (db)", () => {
  let pool: pg.Pool;
  let batchId: string;
  const at = (h: number) => new Date(Date.UTC(2034, 2, 6, h)).toISOString();

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    batchId = (await pool.query(`insert into batches (week_start, status) values ('2034-03-06', 'draft') returning id`)).rows[0].id;
  });
  const made: string[] = [];
  /** Unmark at the end (a plain update, no audit): other db tests count the library without style examples. */
  const unmark = () => pool.query(`update media set example_for = null where id = any($1::uuid[]) and example_for is not null`, [made]);
  afterAll(async () => {
    if (pool) await unmark();
    await pool?.end();
  });

  const clip = async (): Promise<string> => {
    const id = (
      await pool.query(`insert into media (content_hash, r2_key, status, role, lifecycle) values ($1, $2, 'ready', 'final', 'ready') returning id`, [
        `test-example-race-${randomUUID()}`,
        `library/${randomUUID()}.mp4`,
      ])
    ).rows[0].id as string;
    made.push(id);
    return id;
  };
  const draftFor = (c: pg.PoolClient, mediaId: string, platform: string, h: number) =>
    c.query(`insert into batch_items (batch_id, media_id, platform, scheduled_for, status) values ($1, $2, $3, $4, 'draft') returning id`, [batchId, mediaId, platform, at(h)]);
  const pending = async (id: string) =>
    (await pool.query(`select count(*)::int as n from batch_items where media_id = $1 and status in ('draft','approved','queued','publishing','unknown','failed')`, [id])).rows[0].n as number;
  const state = async (id: string) => (await pool.query(`select lifecycle, example_for from media where id = $1`, [id])).rows[0] as { lifecycle: string; example_for: string | null };
  /** Until some other backend is waiting on a lock that `holder` holds. */
  const blockedBy = async (holder: number) => {
    for (let i = 0; i < 500; i++) {
      const n = (await pool.query(`select count(*)::int as n from pg_stat_activity where $1 = any(pg_blocking_pids(pid))`, [holder])).rows[0].n as number;
      if (n > 0) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`nothing ever waited for backend ${holder}`);
  };
  const outcome = (p: Promise<unknown>) =>
    p.then(
      (v) => v,
      (err: { code?: string; message: string }) => err.code ?? err.message,
    );
  const pidOf = async (c: pg.PoolClient) => (await c.query("select pg_backend_pid() as pid")).rows[0].pid as number;

  it("a draft committed while the mark is between reading the clip's posts and archiving the clip is rejected by the mark", async () => {
    const m = await clip();
    const t = await pool.connect();
    try {
      // T adds a draft: its lifecycle trigger now holds the clip row lock (the clip turned scheduled), uncommitted.
      await t.query("begin");
      const draft = (await draftFor(t, m, "instagram", 9)).rows[0].id as string;
      // The mark reads the clip's posts (T's draft isn't committed, so it isn't seen) and queues on the clip lock.
      const mark = outcome(markAsExample(pool, [m], "gym-edit"));
      await blockedBy(await pidOf(t));
      await t.query("commit");
      // Before the fix the mark archived the clip without seeing the draft: rejectedPosts 0, one pending post left.
      expect(await mark).toMatchObject({ ok: true, marked: 1, rejectedPosts: 1 });
      expect(await state(m)).toEqual({ lifecycle: "archived", example_for: "gym-edit" });
      expect(await pending(m)).toBe(0);
      const ev = await pool.query(`select detail from batch_item_events where batch_item_id = $1 and kind = 'reject'`, [draft]);
      expect(ev.rows.map((r) => r.detail)).toEqual([{ reason: "style-example" }]);
    } finally {
      await t.query("rollback").catch(() => {});
      t.release();
      await unmark();
    }
  });

  it("a draft added while the mark is in flight waits for it and is refused (AP001, migration 0025)", async () => {
    const m = await clip();
    const a = await pool.connect();
    const t = await pool.connect();
    try {
      await a.query("begin");
      expect(await markAsExample(a, [m], "montage")).toMatchObject({ ok: true, marked: 1, rejectedPosts: 0 });
      await t.query("begin");
      const add = outcome(draftFor(t, m, "youtube", 10));
      await blockedBy(await pidOf(a));
      await a.query("commit");
      expect(await add, "the draft was let through: is migration 0025 applied on this database?").toBe("AP001");
      await t.query("rollback");
      expect(await state(m)).toEqual({ lifecycle: "archived", example_for: "montage" });
      expect(await pending(m)).toBe(0);
    } finally {
      for (const c of [a, t]) {
        await c.query("rollback").catch(() => {});
        c.release();
      }
      await unmark();
    }
  });
});
