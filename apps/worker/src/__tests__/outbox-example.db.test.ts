import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runOutboxTick, type OutboxPost, type PlatformAdapter, type PublishResult } from "@autopilot/core";
import { PgOutboxStore, type OutboxPool } from "../jobs/outbox.js";

/**
 * F33 review #3: a style example marked before migration 0023 (0020's "Learn from examples" set example_for without
 * archiving) may still have an approved post. The 0023 guard refuses its claim (AP001), and an unguarded claim would
 * abort the whole tick every minute. The outbox now HOLDS that post (no claim, a duplicate-held alert) and the other
 * due posts of the same tick still go out. One rolled-back transaction; the pool wrapper hides every other row, and
 * the fake adapters fail the test if they're handed one. The tick's clock is in 2099.
 */
const url = process.env.DATABASE_URL;
const TICK_AT = new Date("2099-03-12T12:00:00.000Z");
const CADENCE = { dailyCaps: { instagram: 10, youtube: 10, tiktok: 10, snapchat: 1 } };

function scoped(db: pg.PoolClient, allowed: Set<string>): OutboxPool {
  return {
    async query(sql: string, params?: unknown[]) {
      const res = await db.query(sql, params);
      const rows = res.rows.filter((r) => !("idempotency_key" in r) || allowed.has(r.id));
      return { rows, rowCount: res.rowCount };
    },
  };
}

describe.skipIf(!url)("outbox tick with a style example's post (db)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  const tag = Math.random().toString(36).slice(2);
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 1 });
    db = await pool.connect();
    await db.query("begin");
  });
  afterAll(async () => {
    await db?.query("rollback");
    db?.release();
    await pool?.end();
  });

  it("holds the example's post (no claim, an alert) and publishes the other due post in the same tick", async () => {
    const clip = async (k: string) =>
      (await db.query(`insert into media (content_hash, source_path, r2_key, duration_s, width, height, status, role, lifecycle) values ($1, $2, $3, 12, 1080, 1920, 'ready', 'final', 'ready') returning id`, [`obx-ex-${tag}-${k}`, `${k}.mp4`, `library/obx-ex-${tag}-${k}.mp4`])).rows[0].id as string;
    const ex = await clip("example");
    const ok = await clip("own");
    const batch = (await db.query(`insert into batches (week_start, status) values ('2099-03-09', 'draft') returning id`)).rows[0].id;
    const item = async (media: string, platform: string, at: string) => {
      const id = (await db.query(`insert into batch_items (batch_id, media_id, platform, caption, title, scheduled_for, status) values ($1, $2, $3, 'fixture', 'fixture', $4, 'draft') returning id`, [batch, media, platform, at])).rows[0].id as string;
      await db.query(`update batch_items set status = 'approved', approved_at = now() where id = $1`, [id]);
      return id;
    };
    const exItem = await item(ex, "instagram", "2099-03-12T11:40:00Z");
    const okItem = await item(ok, "youtube", "2099-03-12T11:45:00Z");
    await db.query(`update batches set status = 'approved', approved_at = now() where id = $1`, [batch]);
    // The pre-F33 state: marked as an example after its post was approved, not archived.
    await db.query(`update media set example_for = 'workout' where id = $1`, [ex]);

    const allowed = new Set([exItem, okItem]);
    const fake = (platform: "instagram" | "youtube") => {
      const publish = vi.fn(async (post: OutboxPost): Promise<PublishResult> => {
        if (!allowed.has(post.id)) throw new Error(`handed a non-fixture row ${post.id}`);
        return { platformPostId: `${platform}-1`, platformPostUrl: `https://example.invalid/${platform}/1` };
      });
      return { adapter: { platform, publish } as PlatformAdapter, publish };
    };
    const ig = fake("instagram");
    const yt = fake("youtube");
    const r = await runOutboxTick(new PgOutboxStore(scoped(db, allowed), "https://media.example.invalid", () => {}), {
      adapters: { instagram: ig.adapter, youtube: yt.adapter },
      dryRun: false,
      cadence: CADENCE,
      timeZone: "UTC",
      now: () => TICK_AT,
      log: () => {},
    });
    expect(ig.publish).not.toHaveBeenCalled();
    expect(yt.publish).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ published: 1 });
    const st = async (id: string) => (await db.query(`select status from batch_items where id = $1`, [id])).rows[0].status;
    expect(await st(exItem)).toBe("approved"); // never claimed
    expect(await st(okItem)).toBe("published");
    const alert = (await db.query(`select message from alerts where batch_item_id = $1 and kind = 'duplicate-held'`, [exItem])).rows[0];
    expect(alert?.message).toMatch(/style example/);
  });
});
