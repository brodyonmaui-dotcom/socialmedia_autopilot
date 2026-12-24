import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { SERVER_ALERTS } from "@autopilot/engagement/src/push/server-alerts.js";
import { MEDIA_BASE_INVALID_MESSAGE } from "../jobs/outbox.js";
import { BACKUP_WATCH_KEY, LAST_BACKUP_KEY, registerServerCheckJob, runServerCheckOnce, type ServerCheckDeps } from "../jobs/server-check.js";

/** Backup and disk alerts with the real tables, inside one rolled-back transaction. */
const url = process.env.DATABASE_URL;

describe.skipIf(!url)("server check (db)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  const at = (h: number) => new Date(Date.parse("2031-05-05T00:00:00Z") + h * 3_600_000);
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    db = await pool.connect();
  });
  beforeEach(async () => {
    await db.query("rollback").catch(() => {});
    await db.query("begin");
    await db.query("update alerts set acknowledged_at = '2020-01-01', created_at = '2020-01-01' where kind = 'config'");
    await db.query("delete from settings where key = any($1::text[])", [[LAST_BACKUP_KEY, BACKUP_WATCH_KEY]]);
  });
  afterAll(async () => {
    await db?.query("rollback");
    db?.release();
    await pool?.end();
  });
  const check = (h: number, over: Partial<ServerCheckDeps> = {}) => runServerCheckOnce({ query: (s, p) => db.query(s, p) }, { now: at(h), log: () => {}, freeShare: async () => 0.5, ...over });
  const backup = (h: number) =>
    db.query("insert into settings (key, value, updated_at) values ($1, to_jsonb($2::text), now()) on conflict (key) do update set value = excluded.value", [LAST_BACKUP_KEY, at(h).toISOString()]);
  const open = async () => (await db.query("select message from alerts where kind = 'config' and acknowledged_at is null order by created_at")).rows.map((r) => r.message as string);
  const dismiss = (h: number) => db.query("update alerts set acknowledged_at = $1 where kind = 'config' and acknowledged_at is null", [at(h)]);

  it("no backup reported yet: quiet for the first 36 h, then one alert; a good backup closes it", async () => {
    for (const h of [0, 1, 35]) await check(h);
    expect(await open()).toEqual([]);
    for (const h of [37, 38, 90]) await check(h);
    expect(await open()).toEqual([SERVER_ALERTS.backup.message]);
    await backup(91);
    await check(92);
    expect(await open()).toEqual([]);
    await check(126);
    expect(await open()).toEqual([]);
    await check(128);
    expect(await open()).toEqual([SERVER_ALERTS.backup.message]);
  });

  it("disk under 15 %: one alert, again the next day if he dismissed it, closed once there is room", async () => {
    await check(0, { freeShare: async () => 0.151 });
    expect(await open()).toEqual([]);
    const full = { freeShare: async () => 0.149 };
    await check(1, full);
    await check(2, full);
    expect(await open()).toEqual([SERVER_ALERTS.disk.message]);
    await dismiss(3);
    await check(4, full);
    expect(await open()).toEqual([]);
    await check(26, full);
    expect(await open()).toEqual([SERVER_ALERTS.disk.message]);
    await check(27);
    expect(await open()).toEqual([]);
  });

  it("a check that can't be done says nothing; a corrected video address closes its alert", async () => {
    await db.query("insert into alerts (kind, platform, message, created_at) values ('config', 'all', $1, $2)", [MEDIA_BASE_INVALID_MESSAGE, at(0)]);
    await check(1, { freeShare: async () => Promise.reject(new Error("ENOENT")), publicMediaBase: "nope" });
    expect(await open()).toEqual([MEDIA_BASE_INVALID_MESSAGE]);
    await check(2, { publicMediaBase: "https://media.example/x" });
    expect(await open()).toEqual([]);
  });

  it("registers its own queue, hourly, and looks once at the start (with the real disk)", async () => {
    const calls: string[] = [];
    await registerServerCheckJob(
      { createQueue: async (n) => calls.push(`create ${n}`), work: async (n) => calls.push(`work ${n}`), schedule: async (n, c) => calls.push(`schedule ${n} ${c}`) },
      { query: (s, p) => db.query(s, p) },
      {},
    );
    expect(calls).toEqual(["create server-check", "work server-check", "schedule server-check 23 * * * *"]);
    expect((await db.query("select 1 from settings where key = $1", [BACKUP_WATCH_KEY])).rows).toHaveLength(1);
  });
});
