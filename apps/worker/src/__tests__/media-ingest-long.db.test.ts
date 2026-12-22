import { randomUUID } from "node:crypto";
import { copyFileSync, writeFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ProbeResult, QaResult } from "@autopilot/media";
import { completeUpload, putPart, signParts, startUpload, uploadStatuses } from "../../../web/lib/uploads/data.js";
import { fakeStorage } from "../../../web/lib/uploads/__tests__/fake-storage.js";
import { cleanupIncoming, drainMediaIngest, freeBytesAt, notEnoughSpace, registerMediaIngestJob, remuxTimeoutMs, runMediaIngestOnce, runMediaQaOnce, type IngestRunner } from "../jobs/media-ingest.js";

/** Long recordings (10 to 90 min, up to 12 GB): disk space, a running file stays claimed, light QA. One rolled-back transaction. */
const url = process.env.DATABASE_URL;
const quiet = () => {};
const GB = 1024 ** 3;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("limits for a 12 GB file", () => {
  it("the remux gets more time with the size, never less than before", () => {
    expect(remuxTimeoutMs(2 * GB)).toBe(15 * 60_000);
    // Read + write + the same again for +faststart, all at 30 MB/s.
    expect(remuxTimeoutMs(12 * GB)).toBeGreaterThanOrEqual(((12 * GB * 4) / 30e6) * 1000);
    expect(remuxTimeoutMs(12 * GB)).toBeLessThan(30 * 60_000);
  });
  it("the tick doesn't expire while a 12 GB file is worked on", async () => {
    let expire = 0;
    await registerMediaIngestJob({ createQueue: async () => {}, work: async () => "", schedule: async (_n: string, _c: string, _d: unknown, o: { expireInSeconds: number }) => void (expire = o.expireInSeconds) } as never, { db: { query: async () => ({ rows: [] }) }, storage: null });
    const oneFileS = (12 * GB * 3) / 30e6 + remuxTimeoutMs(12 * GB) / 1000; // download, hash and upload, plus the remux
    expect(expire).toBeGreaterThan(oneFileS * 3);
    expect(expire).toBeLessThan(24 * 3600); // pg-boss refuses more
  });
  it("says the size in plain words and reads the real disk", async () => {
    expect(notEnoughSpace(9 * GB)).toBe("Not enough free space on the server for this 9 GB recording. Free up space there first, then upload it again.");
    expect(notEnoughSpace(9.42 * GB)).toContain("9.4 GB");
    expect(await freeBytesAt("/")).toBeGreaterThan(0);
    expect(await freeBytesAt("/no/such/dir")).toBeNull();
  });
});

describe.skipIf(!url)("ingest of long recordings (db, fake storage + runner)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  const run = randomUUID().slice(0, 8);
  const storage = fakeStorage();
  const row = async (id: string) => (await db.query("select * from uploads where id = $1", [id])).rows[0];
  const media = async (id: string) => (await db.query("select * from media where id = $1", [id])).rows[0];
  const facts = (durationS: number): ProbeResult => ({ width: 1080, height: 1920, fps: 30, durationS, hasAudio: true, hasLocationTags: false });
  const runner = (durationS: number, over: Partial<IngestRunner> = {}) => {
    const calls: string[] = [];
    const r: IngestRunner & { calls: string[] } = {
      calls,
      async strip(i, o) {
        calls.push("strip");
        copyFileSync(i, o);
        return { capturedAt: null };
      },
      probeClean: async () => ({ probe: facts(durationS), locationKeys: [], deviceKeys: [] }),
      async posterAndFingerprint(_p, jpg) {
        writeFileSync(jpg, "jpg");
        return { posterOk: true, fingerprint: null };
      },
      async qa(_p, probe) {
        calls.push("qa");
        return { probe, issues: [], version: 2 } as unknown as QaResult;
      },
      async longRawQa(_p, probe) {
        calls.push("longRawQa");
        return { probe, issues: [], version: 2, sampled: true } as unknown as QaResult;
      },
      ...over,
    };
    return r;
  };
  let n = 0;
  /** An uploaded file; `claims` = the size its row says (the bytes stay tiny). */
  const uploaded = async (o: { role?: "raw" | "final"; claims?: number } = {}) => {
    const body = new TextEncoder().encode(`long-${run}-${++n}`);
    const s = await startUpload(db, storage, { name: `pod-${run}-${n}.mov`, size: body.byteLength, type: "video/quicktime", role: o.role ?? "raw", videoType: "yap" }, quiet);
    if (!s.ok) throw new Error(s.error);
    await putPart(db, storage, s.uploadId, 1, body, quiet);
    expect(await completeUpload(db, storage, s.uploadId, quiet)).toMatchObject({ ok: true });
    await db.query("update uploads set size_bytes = $2 where id = $1", [s.uploadId, o.claims ?? body.byteLength]);
    return s.uploadId;
  };
  const deps = (r: IngestRunner, ids: string[], over: object = {}) => ({ db, storage, runner: r, hasFfmpeg: async () => true, onlyUploadIds: ids, onlyMediaIds: [] as string[], log: quiet, ...over });

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    db = await pool.connect();
    await db.query("begin");
  });
  afterAll(async () => {
    if (db) {
      await db.query("rollback");
      db.release();
    }
    await pool?.end();
  });

  it("too little disk: that upload fails in plain words before any download, once; the next file still goes through", async () => {
    const big = await uploaded({ claims: 9 * GB });
    const small = await uploaded();
    const r = runner(30);
    const downloads = storage.calls.filter((c) => c === "download").length;
    const s = await drainMediaIngest(deps(r, [big, small], { freeBytes: async () => 9 * GB * 2.1 }));
    expect(s).toMatchObject({ processed: 2, done: 1, failed: 1, paused: null });
    expect(await uploadStatuses(db, [big, small])).toEqual([
      { id: big, status: "failed", error: notEnoughSpace(9 * GB) },
      expect.objectContaining({ id: small, status: "done" }),
    ]);
    expect(storage.calls.filter((c) => c === "download").length).toBe(downloads + 1); // only the small one
    expect(await drainMediaIngest(deps(r, [big, small]))).toMatchObject({ processed: 0 }); // no retry by itself
    const enough = await uploaded({ claims: 9 * GB });
    expect((await runMediaIngestOnce(deps(r, [enough], { freeBytes: async () => 9 * GB * 2.3 }))).kind).toBe("done");
    const unknown = await uploaded({ claims: 9 * GB });
    expect((await runMediaIngestOnce(deps(r, [unknown], { freeBytes: async () => null }))).kind).toBe("done");
  });

  it("a file worked on for over 2 h stays with its worker; a dead worker's file still goes stale", async () => {
    const id = await uploaded();
    let second: unknown;
    const r = runner(30, {
      async strip(i, o) {
        await db.query("update uploads set updated_at = now() - interval '3 hours' where id = $1", [id]); // three hours into the job
        await sleep(80); // ... and it says it's alive
        second = await runMediaIngestOnce(deps(runner(30), [id])); // another worker looks
        copyFileSync(i, o);
        return { capturedAt: null };
      },
    });
    expect((await runMediaIngestOnce(deps(r, [id], { heartbeatMs: 10 }))).kind).toBe("done");
    expect(second).toEqual({ kind: "idle" });
    expect(await row(id)).toMatchObject({ status: "done", error: null });

    const dead = await uploaded();
    await db.query("update uploads set status = 'processing', updated_at = now() - interval '3 hours' where id = $1", [dead]);
    await runMediaIngestOnce(deps(runner(30), [dead]));
    expect((await row(dead)).status).toBe("failed");
  });

  it("asking for part links keeps a slow direct upload open past 24 h; an abandoned one is closed and takes no more", async () => {
    const direct = { presignPart: async () => "https://r2.invalid/x", listParts: async () => [] };
    const start = async () => {
      const s = await startUpload(db, storage, { name: `slow-${run}-${++n}.mov`, size: 9 * GB, type: "video/quicktime" }, quiet, direct);
      if (!s.ok) throw new Error(s.error);
      await db.query("update uploads set updated_at = now() - interval '25 hours' where id = $1", [s.uploadId]);
      return s.uploadId;
    };
    const slow = await start();
    const left = await start();
    expect(await signParts(db, direct, slow, [500], quiet)).toMatchObject({ ok: true });
    expect(await cleanupIncoming({ db, storage, onlyUploadIds: [slow, left] })).toMatchObject({ closed: 1 });
    expect((await row(slow)).status).toBe("uploading");
    expect((await row(left)).status).toBe("aborted");
    expect(await signParts(db, direct, left, [1], quiet)).toMatchObject({ ok: false, status: 409 });
  });

  it("a long raw take is sampled while its file is here: no second download, no full decode", async () => {
    const id = await uploaded();
    const r = runner(3600);
    const downloads = storage.calls.filter((c) => c === "download").length;
    const out = await runMediaIngestOnce(deps(r, [id]));
    const m = await media((out as { mediaId: string }).mediaId);
    expect(m.qa).toMatchObject({ sampled: true });
    expect(m.qa_checked_at).not.toBeNull();
    expect(await runMediaQaOnce(deps(r, [], { onlyMediaIds: [m.id] }))).toEqual({ kind: "idle" });
    expect(r.calls).toEqual(["strip", "longRawQa"]);
    expect(storage.calls.filter((c) => c === "download").length).toBe(downloads + 1);
  });

  it("when sampling breaks, the upload is still done and the background step only checks the facts", async () => {
    const id = await uploaded();
    const r = runner(3600, { longRawQa: async () => Promise.reject(new Error("x")) });
    const out = await runMediaIngestOnce(deps(r, [id]));
    expect(out.kind).toBe("done");
    const mediaId = (out as { mediaId: string }).mediaId;
    expect((await media(mediaId)).qa.pending).toBe(true);
    const downloads = storage.calls.filter((c) => c === "download").length;
    expect(await runMediaQaOnce(deps(r, [], { onlyMediaIds: [mediaId] }))).toEqual({ kind: "checked", mediaId });
    expect(storage.calls.filter((c) => c === "download").length).toBe(downloads);
    expect((await media(mediaId)).qa).toMatchObject({ version: 2, issues: [], probe: { durationS: 3600 } });
    expect((await media(mediaId)).qa.pending).toBeUndefined();
  });

  it("a take of 10 minutes or less keeps the full check, whatever it was filed as", async () => {
    for (const [role, durationS] of [["final", 600], ["raw", 300]] as const) {
      const r = runner(durationS);
      const out = (await runMediaIngestOnce(deps(r, [await uploaded({ role })]))) as { mediaId: string };
      expect(r.calls).toEqual(["strip"]);
      expect(await runMediaQaOnce(deps(r, [], { onlyMediaIds: [out.mediaId] }))).toEqual({ kind: "checked", mediaId: out.mediaId });
      expect(r.calls).toEqual(["strip", "qa"]);
    }
  });
});
