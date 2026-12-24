import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CADENCE, runOutboxTick, type OutboxPost } from "@autopilot/core";
import { PgBatchStore } from "../../../web/lib/batches/pg-store.js";
import { rescheduleMissed } from "../../../web/lib/calendar/reschedule.js";
import { PgOutboxStore, type OutboxPool } from "../jobs/outbox.js";

/**
 * A tick reads the due posts once and then sends for minutes. A post he edits, moves or reschedules and approves again in
 * that time must not go out with the caption and time the tick read: the claim is refused, and the next tick takes it fresh.
 * One rolled-back transaction, clock in 2099; the wrapper hides every other post of the database from the tick.
 */
const url = process.env.DATABASE_URL;
const NOW = new Date("2099-06-10T12:00:00.000Z");
const LATER = new Date("2099-06-10T12:01:30.000Z"); // he changes the second post while the first one uploads

describe.skipIf(!url)("a post changed while the tick runs (db)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  let sp = 0;
  let batch: string;
  let first: string;
  let second: string;
  const mine = new Set<string>();

  const outboxPool: OutboxPool = {
    async query(sql, params) {
      const res = await db.query(sql, params);
      return { rows: res.rows.filter((r) => !("idempotency_key" in r) || mine.has(r.id)), rowCount: res.rowCount };
    },
  };
  const webPool = {
    query: (sql: string, params?: unknown[]) => db.query(sql, params),
    connect: async () => {
      const name = `sp${++sp}`;
      const as: Record<string, string> = { begin: `savepoint ${name}`, commit: `release savepoint ${name}`, rollback: `rollback to savepoint ${name}` };
      return { query: (sql: string, params?: unknown[]) => db.query(as[sql] ?? sql, params), release: () => {} };
    },
  } as unknown as pg.Pool;

  const row = async (id: string) => (await db.query("select status, caption, scheduled_for, approved_at from batch_items where id = $1", [id])).rows[0];
  const post = async (key: string, at: string) => {
    const media = (await db.query(`insert into media (content_hash, source_path, r2_key, duration_s, status) values ($1, $2, $3, 14, 'archived') returning id`, [`changed-${sp}-${key}`, `changed-${sp}-${key}.mp4`, `library/changed-${key}.mp4`])).rows[0].id;
    // Microseconds on purpose: a stamp that went through a JS Date would no longer match.
    const id = (await db.query(`insert into batch_items (batch_id, media_id, platform, caption, scheduled_for, status, approved_at) values ($1, $2, 'instagram', $3, $4, 'approved', '2099-06-09T08:00:00.123456Z') returning id`, [batch, media, `old ${key}`, at])).rows[0].id as string;
    mine.add(id);
    return id;
  };
  /** One tick; `during` runs while the first post is being sent. */
  const tick = async (now: Date, during: () => Promise<unknown> = async () => {}) => {
    const sent: OutboxPost[] = [];
    const publish = async (p: OutboxPost) => {
      if (sent.push(p) === 1) await during();
      return { platformPostId: `ig-${p.id}` };
    };
    const r = await runOutboxTick(new PgOutboxStore(outboxPool, "https://media.example", () => {}), {
      adapters: { instagram: { platform: "instagram", publish } },
      dryRun: false,
      cadence: DEFAULT_CADENCE,
      timeZone: "UTC",
      now: () => now,
    });
    return { r, sent: sent.map((p) => p.caption) };
  };
  const approveAgain = (patch: { caption?: string; scheduled_for?: string }) => {
    const store = new PgBatchStore(webPool);
    return store
      .apply(batch, [{ itemId: second, from: "approved", to: "draft", eventKind: "edit", patch }], "approved", null, LATER)
      .then(() => store.apply(batch, [{ itemId: second, from: "draft", to: "approved", eventKind: "approve" }], "approved", null, LATER));
  };

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 1 });
    db = await pool.connect();
  });
  beforeEach(async () => {
    await db.query("rollback");
    await db.query("begin");
    mine.clear();
    batch = (await db.query("insert into batches (week_start, status, approved_at) values ('2099-06-08', 'approved', now()) returning id")).rows[0].id;
    first = await post("first", "2099-06-10T11:40:00Z");
    second = await post("second", "2099-06-10T11:50:00Z");
  });
  afterAll(async () => {
    await db?.query("rollback");
    db?.release();
    await pool?.end();
  });

  it("nothing changed: both go out (the approval stamp keeps its microseconds)", async () => {
    expect(await tick(NOW)).toMatchObject({ r: { published: 2, skipped: 0 }, sent: ["old first", "old second"] });
  });

  it("a new caption, approved again: not sent by this tick, sent with the new caption by the next", async () => {
    const t = await tick(NOW, () => approveAgain({ caption: "new second" }));
    expect(t).toMatchObject({ r: { published: 1, skipped: 1 }, sent: ["old first"] });
    expect(await row(second)).toMatchObject({ status: "approved", caption: "new second", approved_at: LATER });
    expect((await row(first)).status).toBe("published");
    expect((await tick(new Date("2099-06-10T12:02:00Z"))).sent).toEqual(["new second"]);
  });

  it("moved to tomorrow, approved again: it waits for tomorrow", async () => {
    const t = await tick(NOW, () => approveAgain({ scheduled_for: "2099-06-11T11:50:00Z" }));
    expect(t.sent).toEqual(["old first"]);
    expect((await tick(new Date("2099-06-10T12:02:00Z"))).sent).toEqual([]);
    expect(await row(second)).toMatchObject({ status: "approved", scheduled_for: new Date("2099-06-11T11:50:00Z") });
  });

  it("Reschedule keeps it approved but stamps it again, so the old time is not used", async () => {
    let to: string | null | undefined;
    const t = await tick(NOW, async () => {
      to = (await rescheduleMissed(webPool, [second], new Date("2099-06-10T12:51:00Z"), "UTC", null))[0]?.to; // missed by then
    });
    expect(to).toBeTruthy();
    expect(t.sent).toEqual(["old first"]);
    expect(await row(second)).toMatchObject({ status: "approved", scheduled_for: new Date(to!) });
  });

  it("without the stamp the tick read, nothing is claimed", async () => {
    const store = new PgOutboxStore(outboxPool, "https://media.example", () => {});
    expect(await store.claim(second, NOW)).toBe(false); // never listed by this store
    await db.query("update batch_items set approved_at = null where id = $1", [second]);
    expect(await store.claim(second, NOW)).toBe(false);
    expect((await row(second)).status).toBe("approved");
  });
});
