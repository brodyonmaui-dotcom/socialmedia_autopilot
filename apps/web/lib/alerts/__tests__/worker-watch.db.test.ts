import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PushSender } from "@autopilot/engagement/src/push/core.js";
import { SERVER_ALERTS } from "@autopilot/engagement/src/push/server-alerts.js";
import { checkWorkerOnce, startWorkerWatch } from "../worker-watch.js";

/** The web server's look at the worker's heartbeat, with the real tables, inside one rolled-back transaction. Nothing is sent. */
const url = process.env.DATABASE_URL;
const VAPID = { VAPID_PUBLIC_KEY: "p", VAPID_PRIVATE_KEY: "k", VAPID_SUBJECT: "https://app.example" } as unknown as NodeJS.ProcessEnv;

function recorder() {
  const sent: string[] = [];
  const sender: PushSender = { send: async (_s, payload) => (sent.push(payload), { status: 201 }) };
  return { sent, sender };
}

describe.skipIf(!url)("worker watch (db)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  const at = (min: number) => new Date(Date.parse("2031-05-05T00:00:00Z") + min * 60_000);
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    db = await pool.connect();
  });
  beforeEach(async () => {
    await db.query("begin");
    await db.query("update alerts set acknowledged_at = '2020-01-01', created_at = '2020-01-01' where kind = 'config'");
    await db.query("update push_subscriptions set revoked_at = now()");
    await db.query("delete from settings where key in ('worker_status', 'alert_push')");
    await db.query("insert into push_subscriptions (endpoint, p256dh, auth) values ('https://push.example/watch-test', 'a', 'b')");
  });
  afterEach(() => db.query("rollback"));
  afterAll(async () => {
    db?.release();
    await pool?.end();
  });
  const beat = (min: number) =>
    db.query("insert into settings (key, value, updated_at) values ('worker_status', $1::jsonb, now()) on conflict (key) do update set value = excluded.value", [JSON.stringify({ mode: "live", startedAt: at(-60).toISOString(), lastTickAt: at(min).toISOString() })]);
  const open = async () => (await db.query("select message from alerts where kind = 'config' and acknowledged_at is null")).rows.map((r) => r.message as string);

  it("one push per outage, closed when the worker is back, and again for the next outage", async () => {
    const { sent, sender } = recorder();
    const look = (min: number) => checkWorkerOnce(db, sender, VAPID, at(min), () => {});
    await look(0); // it never ran here
    await beat(0);
    await look(14);
    expect(sent).toEqual([]);
    await look(16);
    await look(21);
    expect(await open()).toEqual([SERVER_ALERTS.workerDown.message]);
    await db.query("update alerts set acknowledged_at = $1 where kind = 'config' and acknowledged_at is null", [at(22)]);
    await look(26); // he dismissed it: he knows
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!)).toMatchObject({ count: 1, kinds: ["config"], body: SERVER_ALERTS.workerDown.title });
    await beat(30);
    await look(31);
    expect(await open()).toEqual([]);
    await look(50);
    expect(sent).toHaveLength(2);
    await beat(51);
    await look(52);
    expect(await open()).toEqual([]);
  });

  it("without push keys there is still the alert; a database that can't be read sends nothing", async () => {
    const { sent, sender } = recorder();
    await beat(0);
    await checkWorkerOnce(db, sender, {} as NodeJS.ProcessEnv, at(20), () => {});
    expect(await open()).toHaveLength(1);
    await expect(checkWorkerOnce({ query: async () => Promise.reject(new Error("down")) } as unknown as pg.Pool, sender, VAPID, at(20), () => {})).rejects.toThrow();
    expect(sent).toEqual([]);
  });
});

describe("startWorkerWatch", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    delete (globalThis as { __workerWatch?: unknown }).__workerWatch;
  });
  it("one timer in production, none in development; an error is logged by its name only", async () => {
    vi.useFakeTimers();
    vi.stubEnv("DATABASE_URL", "");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    startWorkerWatch();
    expect(vi.getTimerCount()).toBe(0);
    vi.stubEnv("NODE_ENV", "production");
    startWorkerWatch();
    startWorkerWatch();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(err.mock.calls).toEqual([["[worker-watch] check failed: Error"]]);
  });
});
