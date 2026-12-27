import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { moveUp, moveUpKey, previewMoveUp } from "../move-up.js";

/**
 * "Move up" against the scratch DB. `now` sits in 2096-05, before every other test's fixtures, so only the rows of
 * this file are looked at by id; other files' approved posts may be in the same plan. Clips have no clean file.
 */
const url = process.env.DATABASE_URL;
const TZ = "UTC";
const NOW = new Date("2096-05-07T05:00:00.000Z");
const RUN = `${Date.now()}`;

describe.skipIf(!url)("moveUp (db)", () => {
  let pool: pg.Pool;
  let batchId: string;
  let ids: string[] = [];
  let n = 0;
  const put = async (at: string, status = "approved", over: { attempts?: number } = {}): Promise<string> => {
    const hash = `test-move-up-${RUN}-${n++}`;
    const media = (await pool.query("insert into media (content_hash, source_path, status, role, lifecycle) values ($1, $1, 'ready', 'final', 'ready') returning id", [hash])).rows[0].id;
    const id = (
      await pool.query(
        `insert into batch_items (batch_id, media_id, platform, caption, scheduled_for, status, approved_at, attempts)
         values ($1, $2, 'tiktok', $3, $4, $5, case when $5 = 'approved' then $6::timestamptz end, $7) returning id`,
        [batchId, media, `Move up ${n}`, at, status, new Date("2096-05-01T00:00:00Z"), over.attempts ?? 0],
      )
    ).rows[0].id as string;
    ids.push(id);
    return id;
  };
  const row = async (id: string) => (await pool.query("select *, scheduled_for as at from batch_items where id = $1", [id])).rows[0];
  const mine = async () => (await previewMoveUp(pool, NOW, TZ)).filter((r) => ids.includes(r.id));
  const clear = () => pool.query("update batch_items set status = 'rejected', approved_at = null where id = any($1::uuid[])", [ids]);

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 4 });
    batchId = (await pool.query("insert into batches (week_start, status) values ('2096-05-07', 'approved') returning id")).rows[0].id;
  });
  beforeEach(async () => {
    await clear();
    ids = [];
  });
  afterAll(async () => {
    if (!pool) return;
    await clear();
    await pool.end();
  });

  it("moves approved posts to the times shown: still approved, same key, a new approval stamp, a 'move' event", async () => {
    const id = await put("2096-05-20T10:00:00.000Z");
    const before = await row(id);
    const all = await previewMoveUp(pool, NOW, TZ);
    const to = all.find((r) => r.id === id)!.to;
    expect(to.slice(0, 10)).toBe("2096-05-07");
    expect(await moveUp(pool, all.map(moveUpKey), NOW, TZ, null)).toBe(all.length);
    const after = await row(id);
    expect(after.at.toISOString()).toBe(to);
    expect(after.status).toBe("approved");
    expect(after.idempotency_key).toBe(before.idempotency_key);
    expect(after.approved_at.toISOString()).toBe(NOW.toISOString());
    const ev = (await pool.query("select kind, detail from batch_item_events where batch_item_id = $1", [id])).rows;
    expect(ev).toEqual([{ kind: "move", detail: { reason: "move-up", from: "2096-05-20T10:00:00.000Z", to } }]);
    expect(await mine()).toEqual([]); // and that's it
  });

  it("the calendar changed since he looked: nothing is written", async () => {
    const id = await put("2096-05-20T10:00:00.000Z");
    const seen = (await previewMoveUp(pool, NOW, TZ)).map(moveUpKey);
    const other = await put("2096-05-07T10:00:00.000Z", "draft"); // someone took a time today
    const third = await put("2096-05-07T13:00:00.000Z", "draft");
    expect(await moveUp(pool, seen, NOW, TZ, null)).toBeNull();
    expect((await row(id)).at.toISOString()).toBe("2096-05-20T10:00:00.000Z");
    expect([(await row(other)).status, (await row(third)).status]).toEqual(["draft", "draft"]);
    expect(await moveUp(pool, [], NOW, TZ, null)).toBeNull();
  });

  it("leaves drafts, tried posts, and a time he chose himself", async () => {
    await put("2096-05-20T10:00:00.000Z", "draft");
    await put("2096-05-21T10:00:00.000Z", "approved", { attempts: 1 });
    const his = await put("2096-05-22T10:00:00.000Z");
    await pool.query("insert into batch_item_events (batch_item_id, kind, from_status, to_status, detail) values ($1, 'edit', 'approved', 'draft', $2::jsonb)", [his, JSON.stringify({ scheduled_for: "2096-05-22T10:00:00.000Z" })]);
    expect(await mine()).toEqual([]);
    const words = await put("2096-05-23T10:00:00.000Z"); // only the words were edited: may move
    await pool.query("insert into batch_item_events (batch_item_id, kind, from_status, to_status, detail) values ($1, 'edit', 'approved', 'draft', $2::jsonb)", [words, JSON.stringify({ caption: "x" })]);
    expect((await mine()).map((r) => r.id)).toEqual([words]);
  });
});
