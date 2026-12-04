import { randomUUID } from "node:crypto";
import { SCHEDULABLE_SQL } from "@autopilot/db";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadLibraryCounts } from "../data.js";
import { loadReadyToPost } from "../ready-to-post.js";
import { loadSortQueue } from "../sort.js";

/**
 * F33: style examples are OTHER CREATORS' videos and never reach the posting flow. Per web caller of the shared
 * predicate (NOT_EXAMPLE_SQL): Sort your library, Ready to post, the library's Unsorted / Ready counts, and every
 * calendar path that asks SCHEDULABLE_SQL (add to calendar, past drafts). Real dev DB, one rolled-back transaction.
 * The clips here keep lifecycle new/ready on purpose (marking archives them too): this pins the predicate itself.
 */
const url = process.env.DATABASE_URL;

describe.skipIf(!url)("style examples never reach the web's posting flow (db)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  const run = randomUUID().slice(0, 8);
  const clip = async (tag: string, lifecycle: string, exampleFor: string | null) =>
    String(
      (
        await db.query(
          `insert into media (content_hash, source_path, r2_key, duration_s, status, role, lifecycle, video_type, example_for, captured_at)
           values ($1, $2, $3, 12, 'ready', 'final', $4, 'workout', $5, now()) returning id`,
          [`dbt-ex-${run}-${tag}`, `/clips/ex${run}-${tag}.mp4`, `library/dbt-ex-${run}-${tag}.mp4`, lifecycle, exampleFor],
        )
      ).rows[0].id,
    );

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 2 });
    db = await pool.connect();
    await db.query("begin");
  });
  afterAll(async () => {
    if (db) {
      await db.query("rollback");
      db.release();
    }
    await pool?.end();
  });

  it("Sort your library and the Unsorted count skip an example; a normal clip counts", async () => {
    const before = await loadSortQueue(db as never, { limit: 1 });
    const counts0 = await loadLibraryCounts(db as never);
    await clip("sort-ex", "new", "split-breakdown");
    expect((await loadSortQueue(db as never, { limit: 1 })).total).toBe(before.total);
    expect((await loadLibraryCounts(db as never)).unsorted).toBe(counts0.unsorted);
    await clip("sort-ok", "new", null);
    expect((await loadSortQueue(db as never, { limit: 1 })).total).toBe(before.total + 1);
    expect((await loadLibraryCounts(db as never)).unsorted).toBe(counts0.unsorted + 1);
  });

  it("Ready to post and the Ready count skip an example", async () => {
    const counts0 = await loadLibraryCounts(db as never);
    const ex = await clip("ready-ex", "ready", "gym-edit");
    const ok = await clip("ready-ok", "ready", null);
    const ids = (await loadReadyToPost(db as never, new Date())).map((c) => c.mediaId);
    expect(ids).toContain(ok);
    expect(ids).not.toContain(ex);
    expect((await loadLibraryCounts(db as never)).ready).toBe(counts0.ready + 1);
  });

  it("SCHEDULABLE_SQL (add to calendar, past drafts, roll, catch-up) is false for an example", async () => {
    const ex = await clip("sched-ex", "ready", "workout");
    const ok = await clip("sched-ok", "ready", null);
    const { rows } = await db.query(`select m.id, ${SCHEDULABLE_SQL("m")} as s from media m where m.id = any($1::uuid[])`, [[ex, ok]]);
    expect(Object.fromEntries(rows.map((r) => [r.id, r.s]))).toEqual({ [ex]: false, [ok]: true });
  });
});
