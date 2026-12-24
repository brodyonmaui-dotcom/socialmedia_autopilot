import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { planAddToCalendar } from "../../library/add-to-calendar.js";
import { loadReview } from "../load.js";
import { REVIEW_PLATFORMS } from "../view.js";

/** The times on the Review cards. Real DB (DATABASE_URL), one rolled-back transaction, a clock in 2097. */
const url = process.env.DATABASE_URL;
const NOW = new Date("2097-03-04T06:00:00.000Z");

describe.skipIf(!url)("Review cards: next open times (db)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  const ids: string[] = [];
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 1 });
    db = await pool.connect();
    await db.query("begin");
    // More videos than a platform has room for in 7 days would once leave the last cards without a time.
    for (let i = 0; i < 25; i++) {
      const id = (await db.query(`insert into media (content_hash, source_path, r2_key, duration_s, video_type, status, role, lifecycle) values ($1, $1, $1, 20, 'workout', 'ready', 'final', 'review') returning id`, [`rv-slots-${randomUUID()}`])).rows[0].id as string;
      await db.query(`insert into auto_edits (video_type, source_ids, style, seed, status, result_media_id, origin, finished_at) values ('workout', array[$1]::uuid[], '{}'::jsonb, 1, 'done', $1, 'manual', now())`, [id]);
      ids.push(id);
    }
  });
  afterAll(async () => {
    await db?.query("rollback");
    db?.release();
    await pool?.end();
  });

  it("every card shows the time its own Approve would take right now", async () => {
    const data = await loadReview(db as unknown as pg.Pool, NOW, "UTC");
    const cards = data.cards.filter((c) => ids.includes(c.item.mediaId));
    expect(cards).toHaveLength(ids.length);
    for (const c of [cards[0]!, cards[4]!, cards.at(-1)!]) {
      await db.query("savepoint s");
      await db.query(`update media set lifecycle = 'ready' where id = $1`, [c.item.mediaId]); // what Approve does first
      const plan = await planAddToCalendar(db, { mediaIds: [c.item.mediaId], platforms: REVIEW_PLATFORMS.map((p) => p.id), now: NOW, timeZone: "UTC" });
      await db.query("rollback to savepoint s");
      expect(plan.skipped).toEqual([]);
      expect(c.slots).toEqual(Object.fromEntries(plan.lines.map((l) => [l.platform, l.when])));
    }
  });
});
