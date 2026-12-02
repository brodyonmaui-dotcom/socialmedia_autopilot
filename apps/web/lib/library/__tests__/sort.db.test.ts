import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyCreatorLifecycle } from "@autopilot/db";
import { loadSortQueue, setVideoType } from "../sort.js";

/** Sort your library (S1.2) on the real dev DB (0019), inside one rolled-back transaction. */
const url = process.env.DATABASE_URL;

describe.skipIf(!url)("loadSortQueue + filing (db)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  // Far-past dates put these rows first in the queue (oldest first) without touching anyone else's rows.
  const at = (d: number, h = 12) => new Date(Date.UTC(1971, 4, d, h)).toISOString();
  const mine = new Set<string>();
  const media = async (o: { duration?: number; d?: number; role?: string; lifecycle?: string; status?: string; r2?: string | null } = {}) =>
    (
      await db.query(`insert into media (content_hash, source_path, r2_key, duration_s, status, role, lifecycle, captured_at) values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`, [
        `sort-${randomUUID()}`,
        `clip-${randomUUID().slice(0, 6)}.mp4`,
        o.r2 === undefined ? `library/${randomUUID()}.mp4` : o.r2,
        o.duration ?? 20,
        o.status ?? "ready",
        o.role ?? "final",
        o.lifecycle ?? "new",
        at(o.d ?? 3),
      ])
    ).rows[0].id as string;
  const own = async (o: Parameters<typeof media>[0] = {}) => {
    const id = await media(o);
    mine.add(id);
    return id;
  };

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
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

  it("lists only finished, unsorted, visible clips, oldest first, with hand-post pre-ticks", async () => {
    const before = (await loadSortQueue(db)).total;
    const old = await own({ d: 1, duration: 31.5 });
    const mid = await own({ d: 2 });
    for (const o of [{ role: "raw" }, { lifecycle: "ready" }, { lifecycle: "posted" }, { status: "archived" }, { r2: null }]) await own(o);
    await db.query(`insert into account_posts (platform, platform_post_id, permalink, published_at, duration_s) values ('instagram', $1, 'https://example.invalid/r/1', $2, 31.6)`, [`sort-${randomUUID()}`, at(2, 20)]);
    const q = await loadSortQueue(db);
    expect(q.total).toBe(before + 2);
    const cards = q.cards.filter((c) => mine.has(c.mediaId));
    expect(cards.map((c) => c.mediaId)).toEqual([old, mid]);
    expect(cards[0]!.postedHints).toEqual([{ platform: "instagram", publishedAt: at(2, 20), permalink: "https://example.invalid/r/1" }]);
    expect(cards[1]!.postedHints).toEqual([]);
  });

  it("filing moves a clip out of the queue; the type chips set video_type", async () => {
    const a = await own({ d: 4 });
    const b = await own({ d: 5 });
    expect(await setVideoType(db, [a, b], "workout")).toBe(2);
    const before = await loadSortQueue(db);
    expect(before.cards.find((c) => c.mediaId === a)?.videoType).toBe("workout");
    const r = await applyCreatorLifecycle(db, [a, b], { kind: "file", to: "ready" });
    expect(r.every((x) => x.ok)).toBe(true);
    const after = await loadSortQueue(db);
    expect(after.cards.some((c) => c.mediaId === a || c.mediaId === b)).toBe(false);
    expect(after.total).toBe(before.total - 2);
  });
});
