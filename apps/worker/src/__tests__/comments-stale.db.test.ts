import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTikTokCommentSource } from "@autopilot/adapters";
import { normalizeEngagement, type CommentSource, type EngagementPlatform } from "@autopilot/engagement";
import { PgEngagementStore } from "../jobs/engagement-store.js";
import { runEngagementPollWith } from "../jobs/engagement-poll.js";

/** "Comments haven't been read for 6 h" with the real store, inside one rolled-back transaction. No platform calls. */
const url = process.env.DATABASE_URL;

describe.skipIf(!url)("comments-stale alert (db)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  const T0 = Date.parse("2031-05-05T00:00:00Z");
  const at = (h: number) => new Date(T0 + h * 3_600_000);
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    db = await pool.connect();
    await db.query("begin");
    await db.query("delete from engagement_cursors");
    await db.query("update alerts set acknowledged_at = now() where kind = 'comments-stale' and acknowledged_at is null");
  });
  afterAll(async () => {
    await db?.query("rollback");
    db?.release();
    await pool?.end();
  });

  const rows = async (p: string) =>
    (await db.query(`select message, acknowledged_at from alerts where kind = 'comments-stale' and platform = $1 and created_at >= $2 order by created_at`, [p, at(0)])).rows as Array<{ message: string; acknowledged_at: Date | null }>;
  const poll = (p: EngagementPlatform, s: CommentSource, h: number, startedAt = at(0)) => {
    const store = new PgEngagementStore({ query: (sql, params) => db.query(sql, params) });
    store.loadSettings = async () => normalizeEngagement({ mode: { instagram: "shadow", youtube: "shadow", tiktok: "shadow" } });
    return runEngagementPollWith(store, new Map([[p, s]]), () => {}, at(h), startedAt);
  };

  it("one alert after 6 h without a good poll; closed by a good poll; a new outage raises a new one", async () => {
    let up = true;
    const ig: CommentSource = {
      platform: "instagram",
      async fetchRecent(cursor) {
        if (!up) throw new Error("HTTP 500 access_token=SECRET123");
        return { comments: [], cursor };
      },
      fetchThread: async () => null,
    };
    await poll("instagram", ig, 1);
    up = false;
    await poll("instagram", ig, 6.5);
    expect(await rows("instagram")).toHaveLength(0);
    for (const h of [7, 7.1, 9]) await poll("instagram", ig, h);
    const open = await rows("instagram");
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ acknowledged_at: null, message: expect.stringMatching(/^Instagram comments haven't been read for 6 hours or more/) });
    expect(open[0]!.message).not.toContain("SECRET123");
    // Acknowledged by hand, still down: he knows, no second one.
    await db.query(`update alerts set acknowledged_at = $1 where kind = 'comments-stale' and platform = 'instagram' and acknowledged_at is null`, [at(9)]);
    await poll("instagram", ig, 20);
    expect(await rows("instagram")).toHaveLength(1);
    up = true;
    await poll("instagram", ig, 21);
    up = false;
    await poll("instagram", ig, 28);
    expect((await rows("instagram")).map((r) => r.acknowledged_at === null)).toEqual([false, true]);
    up = true;
    await poll("instagram", ig, 29);
    expect((await rows("instagram")).every((r) => r.acknowledged_at !== null)).toBe(true);
  });

  it("the worker's own downtime doesn't count: hours run from its start", async () => {
    const yt: CommentSource = { platform: "youtube", fetchRecent: async () => Promise.reject(new Error("down")), fetchThread: async () => null };
    await poll("youtube", yt, 50, at(49));
    expect(await rows("youtube")).toHaveLength(0);
    await poll("youtube", yt, 55.1, at(49));
    expect(await rows("youtube")).toHaveLength(1);
  });

  it("TikTok marked unavailable by Zernio is not a good poll (alert); TikTok not connected (placeholder) never alerts", async () => {
    const stub = createTikTokCommentSource();
    for (const h of [1, 8, 30]) await poll("tiktok", stub, h);
    expect(await rows("tiktok")).toHaveLength(0);
    const limited = createTikTokCommentSource({
      apiKey: "k",
      accountId: "a",
      log: () => {},
      fetch: async () => new Response(JSON.stringify({ error: { code: "PLATFORM_LIMITATION", message: "x" } }), { status: 400 }),
    });
    for (const h of [31, 34, 37]) await poll("tiktok", limited, h);
    const r = await rows("tiktok");
    expect(r).toHaveLength(1);
    expect(r[0]!.message).toMatch(/reconnect TikTok through the Business app/);
    expect(new Date((await db.query(`select polled_at from engagement_cursors where platform = 'tiktok'`)).rows[0].polled_at)).toEqual(at(30));
  });
});
