import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ZernioPostState } from "@autopilot/adapters";
import { TIKTOK_REFUSED_LATER } from "@autopilot/core";
import { registerTikTokVerifyJob, runTikTokVerifyOnce } from "../jobs/tiktok-verify.js";

/** Reading back TikToks handed to Zernio, inside one rolled-back transaction with a fake Zernio. */
const url = process.env.DATABASE_URL;

describe.skipIf(!url)("tiktok-verify (db)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  let batch: string;
  const run = randomUUID().slice(0, 8);
  const T0 = Date.parse("2032-06-07T12:00:00Z"); // the posts' time
  const at = (min: number) => new Date(T0 + min * 60_000);

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    db = await pool.connect();
    await db.query("begin");
    batch = (await db.query(`insert into batches (week_start, status) values ('2032-06-07', 'approved') returning id`)).rows[0].id;
  });
  afterAll(async () => {
    await db?.query("rollback");
    db?.release();
    await pool?.end();
  });

  const post = async (tag: string, o: { platform?: string; trial?: object; postId?: string; url?: string; handedOff?: Date; status?: string } = {}) => {
    const media = (await db.query(`insert into media (content_hash, r2_key, duration_s, status) values ($1, $2, 12, 'ready') returning id`, [`dbt-ttv-${run}-${tag}`, `library/dbt-ttv-${run}-${tag}.mp4`])).rows[0].id;
    const id = (
      await db.query(
        `insert into batch_items (batch_id, media_id, platform, caption, scheduled_for, status, approved_at, platform_post_id, platform_post_url, trial, updated_at)
         values ($1, $2, $3, 'x', $4, $5, now(), $6, $7, $8::jsonb, $9) returning id`,
        [batch, media, o.platform ?? "tiktok", at(0), o.status ?? "published", o.postId ?? `z-${tag}`, o.url ?? null, o.trial ? JSON.stringify(o.trial) : null, o.handedOff ?? at(-24 * 60)],
      )
    ).rows[0].id as string;
    return id;
  };
  const get = async (id: string) => (await db.query(`select status, trial, platform_post_url, scheduled_for, attempts, idempotency_key from batch_items where id = $1`, [id])).rows[0];
  const alerts = async (id: string) => (await db.query(`select kind, platform, message, acknowledged_at, pushed_at from alerts where batch_item_id = $1`, [id])).rows;
  const done = async (...ids: string[]) => db.query(`update batch_items set trial = '{"tiktokDraft":true}' where id = any($1)`, [ids]); // out of the next test's way
  const zernio = (states: Record<string, ZernioPostState>) => vi.fn(async (ids: string[]) => new Map(ids.filter((i) => states[i]).map((i) => [i, states[i]!])));
  const quiet = { log: () => {} };

  it("refused later → one final-failure alert he can act on; the post itself is untouched and never looked up again", async () => {
    const id = await post("bad", { trial: { editor: { v: 1 } } });
    const before = await get(id);
    const z = zernio({ "z-bad": { state: "failed", reason: "Duplicate content detected. Please change the caption or media." } });
    await runTikTokVerifyOnce(db, z, { now: at(5), ...quiet });
    expect(z).not.toHaveBeenCalled(); // too early
    expect(await runTikTokVerifyOnce(db, z, { now: at(11), ...quiet })).toEqual({ checked: 1, published: 0, failed: 1, unknown: 0 });
    const a = await alerts(id);
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ kind: "final-failure", platform: "tiktok", acknowledged_at: null, pushed_at: null });
    expect(a[0].message.startsWith(TIKTOK_REFUSED_LATER)).toBe(true);
    expect(a[0].message).toMatch(/Duplicate content detected.*post the clip by hand in the TikTok app/);
    const after = await get(id);
    expect(after).toMatchObject({ status: "published", attempts: before.attempts, scheduled_for: before.scheduled_for, idempotency_key: before.idempotency_key });
    expect(after.trial).toMatchObject({ editor: { v: 1 }, tiktokCheck: { state: "failed", n: 1 } });
    await runTikTokVerifyOnce(db, z, { now: at(300), ...quiet });
    expect(z).toHaveBeenCalledTimes(1);
  });

  it("an earlier, handled failure alert of the same post reopens", async () => {
    const id = await post("again");
    await db.query(`insert into alerts (kind, batch_item_id, platform, message, acknowledged_at, pushed_at) values ('final-failure', $1, 'tiktok', 'gave up after 4 attempts', now(), now())`, [id]);
    await runTikTokVerifyOnce(db, zernio({ "z-again": { state: "failed" } }), { now: at(11), ...quiet });
    expect(await alerts(id)).toEqual([expect.objectContaining({ acknowledged_at: null, pushed_at: null, message: expect.stringContaining("it gave no reason") })]);
  });

  it("live → verified, the link stored only when missing, no alert", async () => {
    const link = "https://www.tiktok.com/@creator/video/7430000000000000000";
    const a = await post("ok");
    const b = await post("ok-link", { url: "https://www.tiktok.com/@creator/video/1" });
    const z = zernio({ "z-ok": { state: "published", url: link }, "z-ok-link": { state: "published", url: link } });
    expect(await runTikTokVerifyOnce(db, z, { now: at(11), ...quiet })).toMatchObject({ checked: 2, published: 2 });
    expect(z).toHaveBeenCalledTimes(1); // one read for both
    expect(await get(a)).toMatchObject({ platform_post_url: link, trial: { tiktokCheck: { state: "published", n: 1 } } });
    expect((await get(b)).platform_post_url).toBe("https://www.tiktok.com/@creator/video/1");
    expect([...(await alerts(a)), ...(await alerts(b))]).toEqual([]);
    await runTikTokVerifyOnce(db, z, { now: at(70), ...quiet });
    expect(z).toHaveBeenCalledTimes(1);
  });

  it("unknown, not listed or unreadable: no alert, five looks (up to 49 h) and then never again", async () => {
    const id = await post("held");
    const z = vi.fn(async (): Promise<Map<string, ZernioPostState>> => {
      if (z.mock.calls.length === 2) throw new Error("HTTP 500");
      return z.mock.calls.length === 1 ? new Map([["z-held", { state: "unknown", status: "scheduled" }]]) : new Map();
    });
    const looks: number[] = [];
    for (let m = 0; m <= 80 * 60; m += 10) {
      const n = z.mock.calls.length;
      await runTikTokVerifyOnce(db, z, { now: at(m), ...quiet });
      if (z.mock.calls.length > n) looks.push(m);
    }
    expect(looks).toEqual([10, 60, 240, 1440, 2940]);
    expect(await alerts(id)).toEqual([]);
    expect(await get(id)).toMatchObject({ status: "published", trial: { tiktokCheck: { state: "unknown", n: 5 } } });
  });

  it("still not out after two days → one alert that says to look in Zernio first, because it may still go out", async () => {
    const id = await post("stuck");
    const z = zernio({ "z-stuck": { state: "unknown", status: "pending" } });
    for (const m of [10, 60, 240, 1440]) await runTikTokVerifyOnce(db, z, { now: at(m), ...quiet });
    expect(await alerts(id)).toEqual([]);
    await runTikTokVerifyOnce(db, z, { now: at(2940), ...quiet });
    const a = await alerts(id);
    expect(a).toEqual([expect.objectContaining({ kind: "final-failure", message: expect.stringMatching(/still lists it as "pending".*in Zernio before you post/) })]);
  });

  it("skips TikTok inbox drafts, posts live at hand-off, other platforms, posts not handed over and old ones", async () => {
    const ids = [
      await post("draft", { trial: { tiktokDraft: true } }),
      await post("live", { postId: "7430000000000000000" }),
      await post("ig", { platform: "instagram" }),
      await post("waiting", { status: "approved" }),
    ];
    const z = zernio({});
    await runTikTokVerifyOnce(db, z, { now: at(15), ...quiet });
    const old = await post("old");
    await runTikTokVerifyOnce(db, z, { now: at(73 * 60), ...quiet });
    expect(z).not.toHaveBeenCalled();
    await done(...ids, old);
  });

  it("a post approved late was handed over for a few minutes later: the wait counts from there", async () => {
    await post("late", { handedOff: at(50) });
    const z = zernio({});
    await runTikTokVerifyOnce(db, z, { now: at(60), ...quiet });
    expect(z).not.toHaveBeenCalled();
    await runTikTokVerifyOnce(db, z, { now: at(66), ...quiet });
    expect(z).toHaveBeenCalledTimes(1);
  });
});

describe("registerTikTokVerifyJob", () => {
  it("without Zernio keys nothing is scheduled", async () => {
    const seen: string[] = [];
    const boss = { createQueue: async (n: string) => void seen.push(`create ${n}`), work: async () => {}, schedule: async (n: string, c: string) => void seen.push(`${n} ${c}`) };
    expect(await registerTikTokVerifyJob(boss, { query: async () => ({ rows: [] }) }, null)).toBe(false);
    expect(seen).toEqual([]);
    expect(await registerTikTokVerifyJob(boss, { query: async () => ({ rows: [] }) }, { apiKey: "k", accountId: "a" })).toBe(true);
    expect(seen).toEqual(["create tiktok-verify", "tiktok-verify */10 * * * *"]);
  });
});
