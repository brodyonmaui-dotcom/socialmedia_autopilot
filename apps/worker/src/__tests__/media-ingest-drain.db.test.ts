import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fingerprintFromFrames } from "@autopilot/core";
import { grabFingerprintFrames, probeWithTags, type QaResult } from "@autopilot/media";
import { HAS_FFMPEG } from "../../../../packages/media/src/__tests__/ffmpeg-available.js";
import { makeClip } from "../../../../packages/media/src/__tests__/synthetic-clips.js";
import { completeUpload, putPart, startUpload } from "../../../web/lib/uploads/data.js";
import { fakeStorage } from "../../../web/lib/uploads/__tests__/fake-storage.js";
import { createMediaIngestDrainer, drainMediaIngest, runMediaIngestOnce, runMediaQaOnce, startMediaIngestListener, type IngestRunner } from "../jobs/media-ingest.js";

/**
 * S1.4 leaner ingest: upload choices copied onto the media row, the drain loop, the notify listener and the real
 * end-to-end run with process counts. DB tests use DATABASE_URL (migrated through 0019); fake storage; fake runner
 * except the last block.
 */
const url = process.env.DATABASE_URL;
const quiet = () => {};
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const FROZEN = { code: "frozen-tail", severity: "fix", fixable: true, detail: "Frozen end." };
const fakeQa = (issues: object[] = []) =>
  ({
    version: 2,
    probe: { width: 1080, height: 1920, fps: 30, durationS: 5, hasAudio: true, hasLocationTags: false },
    blackSegments: [],
    frozenSegments: [],
    warnings: [],
    issues,
    silenceSegments: [],
    checkedAt: "2026-11-26T00:00:00Z",
  }) as unknown as QaResult;

function fakeRunner(over: Partial<IngestRunner> = {}): IngestRunner & { stripped: number; calls: string[] } {
  const r = {
    stripped: 0,
    calls: [] as string[],
    async strip(input: string, out: string) {
      r.stripped++;
      r.calls.push("strip");
      copyFileSync(input, out);
      return { capturedAt: null as string | null };
    },
    async probeClean() {
      r.calls.push("probeClean");
      return { probe: fakeQa().probe, locationKeys: [] as string[], deviceKeys: [] as string[] };
    },
    async posterAndFingerprint(_p: string, jpg: string) {
      r.calls.push("posterAndFingerprint");
      writeFileSync(jpg, "jpg");
      return { posterOk: true, fingerprint: null as string | null };
    },
    async qa() {
      r.calls.push("qa");
      return fakeQa([FROZEN]);
    },
    ...over,
  };
  return r;
}

type Db = pg.PoolClient | pg.Pool;
const uploaded = async (db: Db, storage: ReturnType<typeof fakeStorage>, content: string, name = "clip.mov") => {
  const body = new TextEncoder().encode(content);
  const s = await startUpload(db, storage, { name, size: body.byteLength, type: "video/quicktime" }, quiet);
  if (!s.ok) throw new Error(s.error);
  await putPart(db, storage, s.uploadId, 1, body, quiet);
  expect(await completeUpload(db, storage, s.uploadId, quiet)).toEqual({ ok: true, status: "uploaded" });
  return s.uploadId;
};

describe.skipIf(!url)("media-ingest: upload choices + drain (db, fake storage + runner)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  const run = randomUUID().slice(0, 8);
  const storage = fakeStorage();
  const media = async (id: string) => (await db.query("select m.* from media m join uploads u on u.media_id = m.id where u.id = $1", [id])).rows[0];

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    db = await pool.connect();
    await db.query("begin");
    await db.query("delete from settings where key = 'touchup_autofix'");
  });
  afterAll(async () => {
    if (db) {
      await db.query("rollback");
      db.release();
    }
    await pool?.end();
  });

  it("role / video type / topic are copied from the upload; defaults are 'final' / null / null; a duplicate leaves the existing row alone", async () => {
    const plain = await uploaded(db, storage, `bytes-plain-${run}`);
    const chosen = await uploaded(db, storage, `bytes-chosen-${run}`);
    await db.query("update uploads set role = 'raw', video_type = 'yap', topic = $2 where id = $1", [chosen, "my topic"]);
    const o = { db, storage, runner: fakeRunner(), hasFfmpeg: async () => true, log: quiet };
    expect((await runMediaIngestOnce({ ...o, onlyUploadIds: [plain] })).kind).toBe("done");
    expect((await runMediaIngestOnce({ ...o, onlyUploadIds: [chosen] })).kind).toBe("done");
    expect(await media(plain)).toMatchObject({ role: "final", video_type: null, topic: null, lifecycle: "new" });
    expect(await media(chosen)).toMatchObject({ role: "raw", video_type: "yap", topic: "my topic", lifecycle: "new" });
    const dup = await uploaded(db, storage, `bytes-chosen-${run}`);
    await db.query("update uploads set role = 'final', video_type = 'workout', topic = 'other' where id = $1", [dup]);
    expect((await runMediaIngestOnce({ ...o, onlyUploadIds: [dup] })).kind).toBe("duplicate");
    expect(await media(dup)).toMatchObject({ role: "raw", video_type: "yap", topic: "my topic" });
  });

  it("drain: 3 uploaded rows + one trigger → all 3 done in one drain; QA only after the last upload", async () => {
    const ids = [await uploaded(db, storage, `d1-${run}`), await uploaded(db, storage, `d2-${run}`), await uploaded(db, storage, `d3-${run}`)];
    const runner = fakeRunner();
    const drainer = createMediaIngestDrainer(() => drainMediaIngest({ db, storage, runner, hasFfmpeg: async () => true, log: quiet, onlyUploadIds: ids }));
    await drainer.trigger();
    const rows = (await db.query("select status from uploads where id = any($1)", [ids])).rows;
    expect(rows.map((r) => r.status)).toEqual(["done", "done", "done"]);
    expect(runner.stripped).toBe(3);
    expect(runner.calls.indexOf("qa")).toBeGreaterThan(runner.calls.lastIndexOf("posterAndFingerprint"));
    expect(runner.calls.filter((c) => c === "qa").length).toBeGreaterThanOrEqual(3); // (also any pending clip from the earlier tests in this transaction)
    const m = (await db.query("select count(*)::int n from media m join uploads u on u.media_id = m.id where u.id = any($1) and m.qa_checked_at is not null", [ids])).rows[0];
    expect(m.n).toBe(3);
  });

  it("a failing background QA never fails the ingest and is not retried by the drain", async () => {
    const id = await uploaded(db, storage, `qafail-${run}`);
    const runner = fakeRunner({ qa: async () => Promise.reject(new Error("/secret/qa broke")) });
    const s = await drainMediaIngest({ db, storage, runner, hasFfmpeg: async () => true, log: quiet, onlyUploadIds: [id] });
    expect(s).toMatchObject({ done: 1, failed: 0, qaChecked: 0 });
    expect((await db.query("select status from uploads where id = $1", [id])).rows[0].status).toBe("done");
    const m = await media(id);
    expect(m.qa_checked_at).not.toBeNull();
    expect(m.qa.pending).toBeUndefined();
    expect(m.qa.version).toBeUndefined(); // legacy shape: the slow re-check job redoes it
  });

  it("the per-file summary line: 8-char id, size, step timings; no names or full ids", async () => {
    const id = await uploaded(db, storage, `logline-${run}`, `private-name-${run}.mov`);
    const lines: string[] = [];
    await runMediaIngestOnce({ db, storage, runner: fakeRunner(), hasFfmpeg: async () => true, onlyUploadIds: [id], log: (l) => lines.push(l) });
    const done = lines.find((l) => l.startsWith("[media-ingest] done"))!;
    expect(done).toMatch(new RegExp(`^\\[media-ingest\\] done ${id.slice(0, 8)} · \\d+ MB · remux [\\d.]+s · probe [\\d.]+s · hash [\\d.]+s · poster\\+fp [\\d.]+s · total [\\d.]+s$`));
    expect(lines.join("\n")).not.toContain(`private-name-${run}`);
    expect(lines.join("\n")).not.toContain(id);
  });
});

describe("media-ingest drainer + listener", () => {
  it("a trigger during a drain runs exactly one more pass; one loop at a time", async () => {
    let passes = 0;
    let running = 0;
    let peak = 0;
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const d = createMediaIngestDrainer(async () => {
      passes++;
      running++;
      peak = Math.max(peak, running);
      if (passes === 1) await hold;
      running--;
    });
    const first = d.trigger();
    await tick();
    expect(d.busy()).toBe(true);
    void d.trigger();
    void d.trigger(); // several notifies during one drain still mean ONE more pass
    release();
    await first;
    expect(passes).toBe(2);
    expect(peak).toBe(1);
    expect(d.busy()).toBe(false);
    await d.trigger();
    expect(passes).toBe(3);
  });

  it("a throwing drain is reported and the drainer keeps working", async () => {
    const errs: unknown[] = [];
    let n = 0;
    const d = createMediaIngestDrainer(
      async () => {
        if (++n === 1) throw new Error("x");
      },
      (e) => errs.push(e),
    );
    await d.trigger();
    await d.trigger();
    expect(errs).toHaveLength(1);
    expect(n).toBe(2);
  });

  it.skipIf(!url)("two concurrent drains (two workers) never process the same row", async () => {
    const pool = new pg.Pool({ connectionString: url });
    const storage = fakeStorage();
    const ids: string[] = [];
    try {
      for (let i = 0; i < 6; i++) ids.push(await uploaded(pool, storage, `conc-${randomUUID()}`, "c.mp4"));
      const seen: string[] = [];
      const mk = () =>
        drainMediaIngest({
          db: pool,
          storage,
          runner: fakeRunner({
            async strip(input: string, out: string) {
              seen.push(readFileSync(input, "utf8"));
              await tick(15);
              copyFileSync(input, out);
              return { capturedAt: null };
            },
          }),
          hasFfmpeg: async () => true,
          log: quiet,
          onlyUploadIds: ids,
          onlyMediaIds: [],
        });
      const [a, b] = await Promise.all([mk(), mk()]);
      expect(a.done + b.done).toBe(6);
      expect(seen).toHaveLength(6);
      expect(new Set(seen).size).toBe(6);
      expect((await pool.query("select status from uploads where id = any($1)", [ids])).rows.every((r) => r.status === "done")).toBe(true);
    } finally {
      const m = (await pool.query("select media_id from uploads where id = any($1)", [ids])).rows.map((r) => r.media_id).filter(Boolean);
      await pool.query("delete from uploads where id = any($1)", [ids]);
      await pool.query("delete from media where id = any($1)", [m]);
      await pool.end();
    }
  }, 30_000);

  it("listener: LISTENs on media_ingest, notifies on a notification, reconnects with backoff after a drop and a failed connect", async () => {
    type H = Record<string, Array<(...a: any[]) => void>>;
    const clients: Array<{ h: H; queries: string[]; ended: boolean }> = [];
    let connects = 0;
    const makeClient = () => {
      const c = { h: {} as H, queries: [] as string[], ended: false };
      clients.push(c);
      return {
        async connect() {
          if (++connects === 2) throw new Error("down"); // the first reconnect fails
        },
        async query(sql: string) {
          c.queries.push(sql);
        },
        on(ev: string, cb: (...a: any[]) => void) {
          (c.h[ev] ??= []).push(cb);
        },
        removeAllListeners() {
          c.h = {};
        },
        async end() {
          c.ended = true;
        },
      };
    };
    let notified = 0;
    const l = startMediaIngestListener({ makeClient: makeClient as never, onNotify: () => notified++, log: quiet, minBackoffMs: 5, maxBackoffMs: 20 });
    await tick(20);
    expect(clients).toHaveLength(1);
    expect(clients[0]!.queries).toEqual(["listen media_ingest"]);
    expect(notified).toBe(1); // catch-up on connect
    clients[0]!.h.notification![0]!({ channel: "media_ingest", payload: "x" });
    expect(notified).toBe(2);
    clients[0]!.h.error![0]!(new Error("dropped")); // lost → client 2 (connect fails) → client 3 (works)
    await tick(150);
    expect(clients.length).toBeGreaterThanOrEqual(3);
    expect(clients[clients.length - 1]!.queries).toEqual(["listen media_ingest"]);
    expect(notified).toBe(3); // catch-up after the successful reconnect
    await l.stop();
    const n = clients.length;
    await tick(60);
    expect(clients.length).toBe(n);
  });
});

describe.skipIf(!HAS_FFMPEG || !url)("media-ingest end to end (real ffmpeg, process counts)", () => {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-ingest-e2e-"));
  const oldPath = process.env.PATH;
  afterAll(() => {
    process.env.PATH = oldPath;
    delete process.env.AP_PROC_LOG;
    rmSync(dir, { recursive: true, force: true });
  });

  it("a clip with a location tag + a device tag: 2 ffmpeg + 2 ffprobe before done, QA after; clean file has no tags; fingerprint equals the old path's; poster exists", async () => {
    const real = Object.fromEntries(["ffmpeg", "ffprobe"].map((b) => [b, execFileSync("which", [b], { encoding: "utf8" }).trim()]));
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const log = join(dir, "procs.log");
    writeFileSync(log, "");
    for (const b of ["ffmpeg", "ffprobe"]) {
      const f = join(bin, b);
      writeFileSync(f, `#!/bin/sh\necho ${b} >> "$AP_PROC_LOG"\nexec ${real[b]} "$@"\n`);
      chmodSync(f, 0o755);
    }
    const counts = () => {
      const l = readFileSync(log, "utf8").split("\n").filter(Boolean);
      return { ffmpeg: l.filter((x) => x === "ffmpeg").length, ffprobe: l.filter((x) => x === "ffprobe").length };
    };
    const base = await makeClip(dir, "location-tag"); // made before the counting wrappers are on PATH
    // Real phone-style keys: QuickTime location + device make/model (mdta atoms).
    const clip = join(dir, "phone.mp4");
    execFileSync("ffmpeg", ["-v", "error", "-y", "-i", base, "-c", "copy", "-movflags", "use_metadata_tags", "-metadata", "com.apple.quicktime.location.ISO6709=+00.0000+000.0000/", "-metadata", "com.apple.quicktime.make=DemoPhone", "-metadata", "com.apple.quicktime.model=DemoModel", clip]);
    const raw = await probeWithTags(clip);
    expect(raw.locationKeys).toEqual(expect.arrayContaining(["location", "com.apple.quicktime.location.ISO6709"]));
    expect(raw.deviceKeys).toEqual(expect.arrayContaining(["com.apple.quicktime.make", "com.apple.quicktime.model"]));
    process.env.AP_PROC_LOG = log;
    process.env.PATH = `${bin}:${oldPath}`;

    const pool = new pg.Pool({ connectionString: url });
    const db = await pool.connect();
    await db.query("begin");
    try {
      await db.query("delete from settings where key = 'touchup_autofix'");
      const storage = fakeStorage();
      const body = new Uint8Array(readFileSync(clip));
      const s = await startUpload(db, storage, { name: "gps.mp4", size: body.byteLength, type: "video/mp4" }, quiet);
      if (!s.ok) throw new Error(s.error);
      await putPart(db, storage, s.uploadId, 1, body, quiet);
      await completeUpload(db, storage, s.uploadId, quiet);
      const r = await runMediaIngestOnce({ db, storage, hasFfmpeg: async () => true, onlyUploadIds: [s.uploadId], log: quiet });
      expect(r.kind).toBe("done");
      const atDone = counts();
      expect(atDone.ffmpeg).toBe(2); // remux; poster + fingerprint
      expect(atDone.ffprobe).toBe(2); // the raw file (capture time / layout); the clean file (facts + location/device check)
      const mediaId = (r as { mediaId: string }).mediaId;
      const m = (await db.query("select * from media where id = $1", [mediaId])).rows[0];
      expect(m.qa_checked_at).toBeNull(); // QA has not run yet

      // Background QA: one more ffmpeg, no extra ffprobe (the stored facts are reused).
      expect(await runMediaQaOnce({ db, storage, hasFfmpeg: async () => true, log: quiet, onlyMediaIds: [mediaId] })).toMatchObject({ kind: "checked", mediaId });
      const afterQa = counts();
      expect(afterQa.ffmpeg - atDone.ffmpeg).toBe(1);
      expect(afterQa.ffprobe - atDone.ffprobe).toBe(0);
      const q = (await db.query("select qa, qa_checked_at from media where id = $1", [mediaId])).rows[0];
      expect(q.qa).toMatchObject({ version: 2, probe: { hasAudio: true } });
      expect(q.qa.pending).toBeUndefined();
      expect(q.qa_checked_at).not.toBeNull();

      process.env.PATH = oldPath;
      // The stored clean file: no location, no device tag, no coordinate or device bytes.
      const stored = join(dir, "stored.mp4");
      writeFileSync(stored, storage.objects.get(m.r2_key)!);
      const clean = await probeWithTags(stored);
      expect(clean.locationKeys).toEqual([]);
      expect(clean.deviceKeys).toEqual([]);
      expect(readFileSync(stored).includes(Buffer.from("DemoPhone"))).toBe(false);
      expect(readFileSync(stored).includes(Buffer.from("+00.0000+000.0000"))).toBe(false);
      // The poster is stored, a bare JPEG.
      const poster = storage.objects.get(m.poster_key)!;
      expect(poster).toBeTruthy();
      expect(Buffer.from(poster.subarray(0, 2)).toString("hex")).toBe("ffd8");
      expect(Buffer.from(poster).includes(Buffer.from("Exif"))).toBe(false);
      // The fingerprint equals the old one-process-per-frame path on the same file.
      const g = await grabFingerprintFrames(stored, { durationS: Number(m.duration_s) });
      const old = fingerprintFromFrames(g.durationS, g.frames);
      expect(old).toMatch(/^v1:/);
      expect(m.fingerprint).toBe(old);
    } finally {
      process.env.PATH = oldPath;
      await db.query("rollback");
      db.release();
      await pool.end();
    }
  }, 180_000);
});
