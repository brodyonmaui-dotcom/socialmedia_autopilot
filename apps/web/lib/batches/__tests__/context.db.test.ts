import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadBatchFresh } from "../../calendar/load.js";
import { planApproveSome, planMove } from "../../calendar/plan.js";

/** The daily limit far from a post's own week. Real DB (DATABASE_URL), one rolled-back transaction, a clock in 2096. */
const url = process.env.DATABASE_URL;
const WEEK = "2096-03-05"; // a Monday
const NOW = new Date(`${WEEK}T06:00:00.000Z`);
const ENV = { ...process.env, TZ_CREATOR: "UTC" };
const FAR = "2096-04-04"; // more than four weeks after the post's own week

describe.skipIf(!url)("daily limit on the day a post really goes out (db)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  let batchId: string;
  let itemId: string;
  let cap: number;
  const media = async (key: string) =>
    (await db.query(`insert into media (content_hash, source_path, r2_key, status, role, lifecycle) values ($1, $1, $1, 'ready', 'final', 'ready') returning id`, [`ctx-${key}-${randomUUID()}`])).rows[0].id as string;
  const batch = async (week: string) => (await db.query(`insert into batches (week_start, status) values ($1, 'draft') returning id`, [week])).rows[0].id as string;
  const put = async (batch: string, at: string) =>
    (await db.query(`insert into batch_items (batch_id, media_id, platform, caption, scheduled_for, status) values ($1, $2, 'tiktok', 'Slow reps, honest weight.', $3, 'draft') returning id`, [batch, await media("m"), at])).rows[0].id as string;
  const fresh = async () => (await loadBatchFresh(db as unknown as pg.Pool, batchId, NOW, ENV))!;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 1 });
    db = await pool.connect();
    await db.query("begin");
    batchId = await batch(WEEK);
    itemId = await put(batchId, "2096-03-07T17:00:00Z");
    cap = (await fresh()).ctx.cadence.dailyCaps.tiktok;
    const later = await batch("2096-04-02");
    for (let i = 0; i < cap; i++) await put(later, `${FAR}T${String(8 + i).padStart(2, "0")}:00:00Z`);
  });
  afterAll(async () => {
    await db?.query("rollback");
    db?.release();
    await pool?.end();
  });

  it("a move to a full day weeks ahead is refused; the free day after it is fine", async () => {
    const { batch, ctx } = await fresh();
    expect(planMove(batch, ctx, [itemId], FAR, null, NOW)).toEqual({ ok: false, reason: `can't move there: tiktok: ${cap + 1} posts on ${FAR}, cap ${cap}` });
    expect(planMove(batch, ctx, [itemId], "2096-04-05", null, NOW).ok).toBe(true);
  });

  it("a post already standing on that full day isn't approved", async () => {
    await db.query(`update batch_items set scheduled_for = $2 where id = $1`, [itemId, `${FAR}T17:00:00Z`]);
    const { batch } = await fresh();
    const plan = planApproveSome(batch, [itemId], NOW);
    expect(plan.approved).toEqual([]);
    expect(plan.stayed[0]!.reason).toBe(`tiktok: ${cap + 1} posts on ${FAR}, cap ${cap}`);
  });

  it("a post moved to before its own week still sees that day's posts", async () => {
    const ahead = await batch("2096-04-30");
    const mine = await put(ahead, "2096-05-02T17:00:00Z");
    const { batch: b, ctx } = (await loadBatchFresh(db as unknown as pg.Pool, ahead, NOW, ENV))!;
    expect(planMove(b, ctx, [mine], FAR, null, NOW).ok).toBe(false);
  });
});
