import pg from "pg";
import { afterAll, beforeAll, expect, it, describe } from "vitest";
import { REVIEW_IDLE_HOURS, REVIEW_STATE_SQL } from "../jobs/review-nudge.js";

/** The counts behind the review nudge, against the dev DB inside one rolled-back transaction. */
const url = process.env.DATABASE_URL;

describe.skipIf(!url)("review nudge counts (db)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    db = await pool.connect();
    await db.query("begin isolation level repeatable read"); // other test files may commit meanwhile
  });
  afterAll(async () => {
    await db?.query("rollback");
    db?.release();
    await pool?.end();
  });

  it("failed edits and a redo parked for Claude are not 'made'; old failures don't count", async () => {
    const read = async () => (await db.query(REVIEW_STATE_SQL, [REVIEW_IDLE_HOURS])).rows[0] as { made_recently: number; failed_recently: number };
    const add = (status: string, origin: string, hoursAgo: number) =>
      db.query(`insert into auto_edits (video_type, source_ids, style, seed, status, origin, requested_at) values ('workout', array[gen_random_uuid()], '{}', 1, $1, $2, now() - make_interval(hours => $3))`, [status, origin, hoursAgo]);
    const a = await read();
    await add("failed", "top-up", 5);
    await add("failed", "top-up", 100);
    await add("queued", "cloud-redo", 1);
    const b = await read();
    expect([b.made_recently - a.made_recently, b.failed_recently - a.failed_recently]).toEqual([0, 1]);
    await add("queued", "manual", 100);
    await add("done", "manual", 1);
    expect((await read()).made_recently - a.made_recently).toBe(2);
  });
});
