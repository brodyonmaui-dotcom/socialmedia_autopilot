import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setFfmpegCrossProcessLock, withFfmpeg } from "@autopilot/media";
import { FFMPEG_LOCK_KEY, pgFfmpegLock } from "../jobs/ffmpeg-lock.js";

/** F28: one heavy ffmpeg job at a time across the worker and a one-off catch-up CLI container. */
const url = process.env.DATABASE_URL;

describe("withFfmpeg + the cross-process lock hook", () => {
  it("runs each gated fn inside the lock when one is set; none set = the in-process gate only", async () => {
    const seen: string[] = [];
    setFfmpegCrossProcessLock(async (fn) => {
      seen.push("lock");
      try {
        return await fn();
      } finally {
        seen.push("unlock");
      }
    });
    try {
      expect(await withFfmpeg("ingest", async () => (seen.push("ffmpeg"), 7))).toBe(7);
      await expect(withFfmpeg("background", async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
      expect(seen).toEqual(["lock", "ffmpeg", "unlock", "lock", "unlock"]);
    } finally {
      setFfmpegCrossProcessLock(null);
    }
    expect(await withFfmpeg("ingest", async () => 8)).toBe(8);
    expect(seen).toHaveLength(5);
  });

  it("database trouble never blocks media work", async () => {
    const broken = { query: async () => ({ rows: [] }), connect: async () => Promise.reject(new Error("db down")) };
    expect(await pgFfmpegLock(broken, { exclusive: true })(async () => "ran")).toBe("ran");
  });
});

describe.skipIf(!url)("pgFfmpegLock (real Postgres advisory locks)", () => {
  let pool: pg.Pool;
  let other: pg.PoolClient;
  const key = FFMPEG_LOCK_KEY + 1000 + Math.floor(Math.random() * 1000); // a private key: never collides with a running worker
  const tryLock = async (fn: string) => {
    const ok = (await other.query(`select ${fn}($1) as ok`, [key])).rows[0].ok === true;
    if (ok) await other.query(`select ${fn.replace("try_advisory_lock", "advisory_unlock")}($1)`, [key]);
    return ok;
  };
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 4 });
    other = await pool.connect();
  });
  afterAll(async () => {
    other?.release();
    await pool?.end();
  });

  it("the CLI's exclusive lock holds the worker's shared ones off while its ffmpeg runs, and is released after", async () => {
    const cli = pgFfmpegLock(pool, { exclusive: true, key });
    await cli(async () => {
      expect(await tryLock("pg_try_advisory_lock_shared")).toBe(false);
    });
    expect(await tryLock("pg_try_advisory_lock_shared")).toBe(true);
    await expect(cli(async () => Promise.reject(new Error("ffmpeg failed")))).rejects.toThrow("ffmpeg failed");
    expect(await tryLock("pg_try_advisory_lock")).toBe(true); // released on failure too
  });

  it("the worker's shared lock: other shared holders fine (FFMPEG_CONCURRENCY), the CLI's exclusive waits", async () => {
    const worker = pgFfmpegLock(pool, { exclusive: false, key });
    await worker(async () => {
      expect(await tryLock("pg_try_advisory_lock_shared")).toBe(true);
      expect(await tryLock("pg_try_advisory_lock")).toBe(false);
    });
    expect(await tryLock("pg_try_advisory_lock")).toBe(true);
  });
});
