import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FixError, type QaResult } from "@autopilot/media";
import { fakeStorage } from "../../../web/lib/uploads/__tests__/fake-storage.js";
import { clearLeftoverTempDirs, drainMediaIngest, INGEST_FAILED, INGEST_INTERRUPTED, RETRIES_KEY, runMediaIngestOnce, type IngestRunner } from "../jobs/media-ingest.js";

/** Claude's finished edits first, a second and third try after an interruption, and the temp folders of an earlier life. */
const url = process.env.DATABASE_URL;
const quiet = () => {};

describe("clearLeftoverTempDirs", () => {
  it("only the worker's own old folders: not newer ones, other names, files, or anything behind a link", () => {
    const dir = mkdtempSync(join(tmpdir(), "autopilot-clear-test-"));
    try {
      const old = new Date(Date.now() - 3_600_000);
      const make = (name: string, at = old) => {
        mkdirSync(join(dir, name));
        writeFileSync(join(dir, name, "raw"), "x");
        utimesSync(join(dir, name), at, at);
      };
      const mine = ["autopilot-ingest-aB3xYz", "autopilot-fpf-aB3xYz", "autopilot-igc-aB3xYz"];
      const others = ["autopilot-ingest-toolong1", "autopilot-dev-posters-aB3xYz", "autopilot-igprobe-aB3xYz", "elsewhere"];
      for (const n of [...mine, ...others]) make(n);
      make("autopilot-qa-newOne", new Date());
      writeFileSync(join(dir, "autopilot-fp-aFile1"), "x");
      symlinkSync(join(dir, "elsewhere"), join(dir, "autopilot-qa-aLink1"));
      expect(clearLeftoverTempDirs({ dir, startedAtMs: Date.now() - 60_000, log: quiet })).toBe(3);
      for (const n of mine) expect(existsSync(join(dir, n))).toBe(false);
      for (const n of [...others, "autopilot-qa-newOne", "autopilot-fp-aFile1", "autopilot-qa-aLink1", "elsewhere/raw"]) expect(existsSync(join(dir, n))).toBe(true);
      expect(clearLeftoverTempDirs({ dir: join(dir, "none"), log: quiet })).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!url)("ingest order and retries (db, fake storage + runner)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  const run = randomUUID().slice(0, 8);
  const storage = fakeStorage();
  let clock = Date.parse("2031-04-04T12:00:00Z");
  const runner = (over: Partial<IngestRunner> = {}): IngestRunner => ({
    async strip(i, o) {
      copyFileSync(i, o);
      return { capturedAt: null };
    },
    probeClean: async () => ({ probe: { width: 1080, height: 1920, fps: 30, durationS: 10, hasAudio: true, hasLocationTags: false } as never, locationKeys: [], deviceKeys: [] }),
    async posterAndFingerprint(_p, jpg) {
      writeFileSync(jpg, "jpg");
      return { posterOk: true, fingerprint: null };
    },
    qa: async () => ({}) as QaResult,
    ...over,
  });
  let n = 0;
  const uploaded = async (minutesAgo = 0, q: pg.Pool | pg.PoolClient = db) => {
    const key = `incoming/${run}-${++n}.mov`;
    storage.objects.set(key, new TextEncoder().encode(`retry-${run}-${n}`));
    const { rows } = await q.query(`insert into uploads (original_name, size_bytes, r2_key, s3_upload_id, status, updated_at) values ($1, 20, $2, 'mpu', 'uploaded', now() - make_interval(mins => $3)) returning id`, [`retry-${run}-${n}.mov`, key, minutesAgo]);
    return String(rows[0].id);
  };
  const cloudEdit = async (uploadId: string) => {
    const src = String((await db.query(`insert into media (content_hash, source_path, r2_key, duration_s, status) values ($1, 'a.mov', $2, 30, 'ready') returning id`, [`retry-${run}-${++n}`, `library/retry-${run}-${n}.mp4`])).rows[0].id);
    const edl = { v: 1, fit: "fill", clips: [{ mediaId: src, inS: 2, outS: 12, speed: 1 }], texts: [], sound: null, originalVolume: 1, coverS: 3 };
    const { rows } = await db.query(
      `insert into auto_edits (video_type, source_ids, style, seed, status, origin, started_at, template, edl, title, upload_id) values ('workout', $1::uuid[], '{}', 1, 'running', 'cloud', now(), 'gym-edit', $2, 'A set', $3) returning id`,
      [[src], JSON.stringify(edl), uploadId],
    );
    return String(rows[0].id);
  };
  const row = async (id: string) => (await db.query("select * from uploads where id = $1", [id])).rows[0];
  const edit = async (id: string) => (await db.query("select * from auto_edits where id = $1", [id])).rows[0];
  const tries = async () => ((await db.query("select value from settings where key = $1", [RETRIES_KEY])).rows[0]?.value ?? {}) as Record<string, { n: number }>;
  const deps = (ids: string[], over: object = {}) => ({ db, storage, runner: runner(), hasFfmpeg: async () => true, onlyUploadIds: ids, onlyMediaIds: [] as string[], log: quiet, now: () => new Date(clock), ...over });
  const died = (id: string) => db.query("update uploads set status = 'processing', updated_at = now() - interval '20 minutes' where id = $1", [id]);
  const down = (over: object) => ({ ...storage, download: async () => Promise.reject(Object.assign(new Error("x"), over)) });

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    db = await pool.connect();
    await db.query("begin");
    await db.query("delete from settings where key = $1", [RETRIES_KEY]);
  });
  afterAll(async () => {
    db?.release();
    await pool?.end();
  });

  it("Claude's finished edit goes before the creator's older files; those keep their order", async () => {
    const [older, old, cloud] = [await uploaded(30), await uploaded(20), await uploaded(1)];
    await cloudEdit(cloud);
    const got: string[] = [];
    for (let i = 0; i < 3; i++) got.push(((await runMediaIngestOnce(deps([old, older, cloud]))) as { uploadId: string }).uploadId);
    expect(got).toEqual([cloud, older, old]);
  });

  it("a storage or network error: rests, is tried again twice, then fails as before; the file and the count are kept right", async () => {
    const id = await uploaded();
    const key = (await row(id)).r2_key;
    const d = deps([id], { storage: down({ code: "ECONNRESET" }) });
    for (const wait of [5, 10]) {
      expect(await drainMediaIngest(d)).toMatchObject({ processed: 1, retried: 1, failed: 0 }); // once per drain: it rests
      expect(await row(id)).toMatchObject({ status: "uploaded", error: null });
      clock += (wait - 1) * 60_000;
      expect(await runMediaIngestOnce(d)).toEqual({ kind: "idle" });
      clock += 2 * 60_000;
    }
    expect(await tries()).toMatchObject({ [id]: { n: 2 } });
    expect(await runMediaIngestOnce(d)).toEqual({ kind: "failed", uploadId: id, reason: INGEST_FAILED });
    expect(await tries()).not.toHaveProperty(id);
    expect(storage.objects.has(key)).toBe(true); // kept 24 h, as before
  });

  it("works on the second try: done, and its count is gone", async () => {
    const id = await uploaded();
    expect((await runMediaIngestOnce(deps([id], { storage: down({ $metadata: { httpStatusCode: 503 } }) }))).kind).toBe("retry");
    clock += 6 * 60_000;
    expect((await runMediaIngestOnce(deps([id]))).kind).toBe("done");
    expect(await tries()).not.toHaveProperty(id);
  });

  it("a file refused for what it is, or an object that isn't there, fails at once", async () => {
    const [bad, gone] = [await uploaded(), await uploaded()];
    const strip = async () => Promise.reject(new FixError("There is no video in this file.", "refused"));
    expect(await runMediaIngestOnce(deps([bad], { runner: runner({ strip }) }))).toEqual({ kind: "failed", uploadId: bad, reason: "There is no video in this file." });
    expect((await runMediaIngestOnce(deps([gone], { storage: down({ name: "NoSuchKey", $metadata: { httpStatusCode: 404 } }) }))).kind).toBe("failed");
    expect(await tries()).toEqual({});
  });

  it("cut short by a server update: picked up again after 3 quiet minutes, a file still being worked on is left alone", async () => {
    const [dead, busy] = [await uploaded(), await uploaded()];
    const quietFor = (id: string, mins: number) => db.query("update uploads set status = 'processing', updated_at = now() - make_interval(mins => $2) where id = $1", [id, mins]);
    await quietFor(dead, 4);
    await quietFor(busy, 2);
    expect(await runMediaIngestOnce(deps([dead, busy]))).toMatchObject({ kind: "done", uploadId: dead });
    expect((await row(busy)).status).toBe("processing");
    await db.query("delete from uploads where id = $1", [busy]);
  });

  it("a worker that died: Claude's edit is taken up again and lands in Review; after two rescues it fails and says so", async () => {
    const ok = await uploaded();
    const okEdit = await cloudEdit(ok);
    await died(ok);
    expect((await runMediaIngestOnce(deps([ok]))).kind).toBe("done");
    expect(await edit(okEdit)).toMatchObject({ status: "done", result_media_id: (await row(ok)).media_id });

    const id = await uploaded();
    const e = await cloudEdit(id);
    const wait = { hasFfmpeg: async () => false }; // rescued, not claimed
    for (let i = 0; i < 2; i++) {
      await died(id);
      await runMediaIngestOnce(deps([id], wait));
      expect((await row(id)).status).toBe("uploaded");
      expect((await edit(e)).status).toBe("running");
    }
    await died(id);
    await runMediaIngestOnce(deps([id], wait));
    expect(await row(id)).toMatchObject({ status: "failed", error: INGEST_INTERRUPTED });
    expect(await edit(e)).toMatchObject({ status: "failed", error: INGEST_INTERRUPTED });
    expect(await tries()).not.toHaveProperty(id);
  });

  it("cut short after the edit was filed: the row closes on that video, nothing is filed twice", async () => {
    const id = await uploaded();
    const e = await cloudEdit(id);
    const first = (await runMediaIngestOnce(deps([id]))) as { mediaId: string };
    storage.objects.set((await row(id)).r2_key, new TextEncoder().encode(`retry-${run}-${n - 1}`));
    await died(id);
    expect(await runMediaIngestOnce(deps([id]))).toEqual({ kind: "duplicate", uploadId: id, mediaId: first.mediaId });
    expect(await edit(e)).toMatchObject({ status: "done", result_media_id: first.mediaId });
  });

  it("two workers find the same dead worker's file: one takes it, one try is counted", async () => {
    await db.query("rollback"); // last test: real rows on the pool from here, removed again below
    const id = await uploaded(20, pool);
    try {
      await pool.query("update uploads set status = 'processing' where id = $1", [id]);
      let strips = 0;
      const r = runner({
        async strip(i, o) {
          strips++;
          expect((await pool.query("select value from settings where key = $1", [RETRIES_KEY])).rows[0].value[id].n).toBe(1);
          await new Promise((s) => setTimeout(s, 100));
          copyFileSync(i, o);
          return { capturedAt: null };
        },
      });
      const out = await Promise.all([1, 2].map(() => runMediaIngestOnce(deps([id], { db: pool, runner: r }))));
      expect(out.map((o) => o.kind).sort()).toEqual(["done", "idle"]);
      expect(strips).toBe(1);
    } finally {
      const m = (await pool.query("delete from uploads where id = $1 returning media_id", [id])).rows[0]?.media_id;
      await pool.query("delete from media where id = $1", [m]);
      await pool.query("delete from settings where key = $1 and value = '{}'::jsonb", [RETRIES_KEY]);
    }
  });
});
