import { describe, expect, it } from "vitest";
import { RETIRED_JOBS, retireOldJobs } from "../jobs/retired.js";
import { QUEUES } from "../queue.js";

describe("retired jobs", () => {
  it("stops the old schedule and closes exports that will never run", async () => {
    const stopped: string[] = [];
    const sql: string[] = [];
    await retireOldJobs({ unschedule: async (n) => void stopped.push(n) }, { query: async (q: string) => (sql.push(q), { rows: [] }) } as never);
    expect(stopped).toEqual(["media-reel-tick"]);
    expect(sql).toHaveLength(1);
    expect(sql[0]).toContain("kind = 'studio' and status in ('queued','running')");
  });

  it("never touches a job that still runs, and never stops the worker", async () => {
    for (const q of RETIRED_JOBS) expect(Object.values(QUEUES)).not.toContain(q);
    const lines: string[] = [];
    const boss = { unschedule: async () => Promise.reject(new Error("db away")) };
    await expect(retireOldJobs(boss, { query: async () => ({ rows: [] }) } as never, (l) => lines.push(l))).resolves.toBeUndefined();
    expect(lines).toEqual(["[retired] cleanup skipped: Error"]);
  });
});
