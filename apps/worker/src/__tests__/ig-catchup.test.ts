import { describe, expect, it } from "vitest";
import { formatCatchup, IG_CATCHUP_CRON, IG_CATCHUP_NO_TZ_LINE, REFUSED, registerIgCatchupJob, runIgCatchup } from "../jobs/ig-catchup.js";
import { QUEUES } from "../queue.js";

/** F28 job without a database: the refusals (probe flag, auto flag, zone, credentials) and the daily registration. */

describe("apply refusal (no database needed)", () => {
  it("refuses --apply without settings.ig_catchup_probe_ok = true, before any platform call", async () => {
    const seen: string[] = [];
    const db = {
      query: async (sql: string, params?: unknown[]) => {
        seen.push(sql);
        return { rows: [] as Array<{ value: unknown }>, params };
      },
      connect: async () => {
        throw new Error("no connection should be taken");
      },
    };
    let fetched = 0;
    const r = await runIgCatchup(
      { db, storage: null, instagram: { accessToken: "x", igUserId: "1" }, zernio: null, timeZone: "UTC", fetch: async () => (fetched++, new Response("{}")), hasFfmpeg: async () => true, log: () => {} },
      { mode: "apply" },
    );
    expect(r.refused).toBe("no-probe-flag");
    expect(fetched).toBe(0);
    expect(seen.every((s) => /^select value from settings/.test(s))).toBe(true);
    expect(formatCatchup(r, "UTC")).toEqual([`ig-catchup apply: ${REFUSED["no-probe-flag"]}`]);
    // The flag must be exactly true (not "true", not 1).
    const truthy = { ...db, query: async () => ({ rows: [{ value: "true" }] }) };
    expect((await runIgCatchup({ db: truthy, storage: null, instagram: { accessToken: "x", igUserId: "1" }, zernio: null, timeZone: "UTC", log: () => {} }, { mode: "apply" })).refused).toBe("no-probe-flag");
  });

  it("refuses without a time zone or Instagram credentials (plan too)", async () => {
    const db = { query: async () => ({ rows: [] }), connect: async () => ({ query: async () => ({ rows: [] }), release() {} }) };
    expect((await runIgCatchup({ db, storage: null, instagram: { accessToken: "x", igUserId: "1" }, zernio: null, timeZone: undefined }, { mode: "plan" })).refused).toBe("no-tz");
    expect((await runIgCatchup({ db, storage: null, instagram: null, zernio: null, timeZone: "UTC" }, { mode: "plan" })).refused).toBe("no-instagram");
  });
});

describe("registerIgCatchupJob (daily 04:10 creator-local)", () => {
  const fakeBoss = () => {
    const b = {
      created: [] as string[],
      handlers: new Map<string, (jobs: unknown) => Promise<unknown>>(),
      schedules: [] as Array<{ name: string; cron: string; options?: object }>,
      async createQueue(name: string) {
        b.created.push(name);
      },
      async work(name: string, h: (jobs: unknown) => Promise<unknown>) {
        b.handlers.set(name, h);
      },
      async schedule(name: string, cron: string, _data?: object, options?: object) {
        b.schedules.push({ name, cron, options });
      },
    };
    return b;
  };

  it("no zone → not scheduled (one line); with a zone → 04:10 in that zone, 1 h expiry, no automatic retry", async () => {
    const lines: string[] = [];
    const db = { query: async () => ({ rows: [] }), connect: async () => ({ query: async () => ({ rows: [] }), release() {} }) };
    const none = fakeBoss();
    expect(await registerIgCatchupJob(none, { db, storage: null, instagram: null, zernio: null, timeZone: undefined, log: (l) => lines.push(l) })).toBe(false);
    expect(lines).toEqual([IG_CATCHUP_NO_TZ_LINE]);
    expect(none.schedules).toEqual([]);
    const b = fakeBoss();
    expect(await registerIgCatchupJob(b, { db, storage: null, instagram: { accessToken: "x", igUserId: "1" }, zernio: null, timeZone: "UTC", log: (l) => lines.push(l) })).toBe(true);
    expect(b.schedules).toEqual([{ name: QUEUES.igCatchup, cron: IG_CATCHUP_CRON, options: { tz: "UTC", expireInSeconds: 3600, retryLimit: 0 } }]);
    expect(IG_CATCHUP_CRON).toBe("10 4 * * *");
    // The handler with nothing set: the probe flag is missing → refused, one log line, nothing else.
    const out = (await b.handlers.get(QUEUES.igCatchup)!([])) as { refused: string };
    expect(out.refused).toBe("no-probe-flag");
    expect(lines.at(-1)).toBe(`[ig-catchup] ${REFUSED["no-probe-flag"]}`);
  });

  it("auto off (probe flag set) → skipped before any platform call", async () => {
    let fetched = 0;
    const db = {
      query: async (_sql: string, params?: unknown[]) => ({ rows: params?.[0] === "ig_catchup_probe_ok" ? [{ value: true }] : [] }),
      connect: async () => ({ query: async () => ({ rows: [] }), release() {} }),
    };
    const r = await runIgCatchup({ db, storage: null, instagram: { accessToken: "x", igUserId: "1" }, zernio: null, timeZone: "UTC", fetch: async () => (fetched++, new Response("{}")) }, { mode: "apply", auto: true });
    expect(r.refused).toBe("auto-off");
    expect(fetched).toBe(0);
  });
});
