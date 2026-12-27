import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { abortUpload, brokenOffUploads, completeUpload, INGEST_CHANNEL, MAX_SIGN_PARTS, putPart, signParts, startUpload, uploadedParts } from "../data.js";
import type { DirectStorage } from "../direct.js";
import { PRESIGN_TTL_S } from "../direct.js";
import { handleParts, handleSign } from "../http.js";
import { DIRECT_PART_SIZE, PART_SIZE, parseUploadChoices, TOPIC_MAX } from "../validate.js";
import { fakeStorage, type FakeStorage } from "./fake-storage.js";

/**
 * S1.3 direct-to-R2 uploads on the real dev DB (migrated through 0019), inside ONE rolled-back transaction. The fake
 * storage stands in for R2; a "browser PUT" is a direct uploadPart call on it, which is what a presigned URL does.
 */
const url = process.env.DATABASE_URL;
const quiet = () => {};

function fakeDirect(s: FakeStorage): DirectStorage & { signed: Array<{ key: string; uploadId: string; n: number; ttl: number }>; failList: boolean } {
  const d = {
    signed: [] as Array<{ key: string; uploadId: string; n: number; ttl: number }>,
    failList: false,
    async presignPart(key: string, uploadId: string, n: number, ttl: number) {
      d.signed.push({ key, uploadId, n, ttl });
      return `https://r2.invalid/${encodeURIComponent(key)}?uploadId=${uploadId}&partNumber=${n}&X-Amz-Expires=${ttl}`;
    },
    async listParts(key: string, uploadId: string) {
      if (d.failList) throw Object.assign(new Error("boom"), { name: "InternalError" });
      const u = s.open.get(uploadId);
      if (!u || u.key !== key) return [];
      return [...u.parts.entries()].map(([n, b]) => ({ n, etag: `"etag-${uploadId}-${n}"`, size: b.byteLength })).sort((a, b) => a.n - b.n);
    },
  };
  return d;
}

describe("parseUploadChoices", () => {
  it("raw / final, the four types, a one-line topic; anything else falls back", () => {
    expect(parseUploadChoices({ role: "raw", videoType: "yap", topic: "  Why I lift\n\t early  " })).toEqual({ role: "raw", videoType: "yap", topic: "Why I lift early", exampleFor: null });
    expect(parseUploadChoices({ role: "admin", videoType: "vlog", topic: 5 })).toEqual({ role: "final", videoType: null, topic: null, exampleFor: null });
    expect(parseUploadChoices(undefined)).toEqual({ role: "final", videoType: null, topic: null, exampleFor: null });
    expect(parseUploadChoices({ topic: "x".repeat(500) }).topic!.length).toBe(TOPIC_MAX);
  });
});

describe.skipIf(!url)("direct-to-R2 uploads (db, fake R2)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  const run = randomUUID().slice(0, 8);
  const storage = fakeStorage();
  const direct = fakeDirect(storage);
  const bytes = (n: number, fill: number) => new Uint8Array(new ArrayBuffer(n)).fill(fill);
  const row = async (id: string) => (await db.query("select * from uploads where id = $1", [id])).rows[0];
  const size = 2 * DIRECT_PART_SIZE + 123;
  const start = async (over: Record<string, unknown> = {}) => {
    const r = await startUpload(db, storage, { name: `take-${run}.mov`, size, type: "video/quicktime", ...over }, quiet, direct);
    if (!r.ok) throw new Error(r.error);
    return r;
  };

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

  it("start: 16 MiB parts, direct, and the creator's choices stored", async () => {
    const r = await start({ role: "raw", videoType: "workout", topic: "Leg day" });
    expect(r).toMatchObject({ partSize: DIRECT_PART_SIZE, direct: true });
    expect(await row(r.uploadId)).toMatchObject({ role: "raw", video_type: "workout", topic: "Leg day", part_size: String(DIRECT_PART_SIZE), status: "uploading" });
  });

  it("start in proxy mode (the browser's fallback), or without a presigner: 8 MiB parts through the server", async () => {
    expect(await start({ mode: "proxy" })).toMatchObject({ partSize: PART_SIZE, direct: false });
    const r = await startUpload(db, storage, { name: `p-${run}.mp4`, size: 20, type: "video/mp4" }, quiet, null);
    expect(r).toMatchObject({ ok: true, partSize: PART_SIZE, direct: false });
    expect((await row((r as { uploadId: string }).uploadId)).role).toBe("final");
  });

  it("sign: one URL per asked part, scoped to that upload's key, short-lived; bad asks refused", async () => {
    const { uploadId } = await start();
    const u = await row(uploadId);
    const ok = await signParts(db, direct, uploadId, [2, 1, 2], quiet);
    expect(ok).toMatchObject({ ok: true, ttlS: PRESIGN_TTL_S });
    expect((ok as { urls: Array<{ n: number }> }).urls.map((x) => x.n)).toEqual([1, 2]);
    expect(direct.signed.slice(-2).every((s) => s.key === u.r2_key && s.uploadId === u.s3_upload_id && s.ttl === PRESIGN_TTL_S)).toBe(true);
    expect(await signParts(db, direct, uploadId, [4], quiet)).toMatchObject({ ok: false, status: 400 }); // only 3 parts
    expect(await signParts(db, direct, uploadId, [0], quiet)).toMatchObject({ ok: false, status: 400 });
    expect(await signParts(db, direct, uploadId, ["1"], quiet)).toMatchObject({ ok: false, status: 400 });
    expect(await signParts(db, direct, uploadId, [], quiet)).toMatchObject({ ok: false, status: 400 });
    expect(await signParts(db, direct, uploadId, Array.from({ length: MAX_SIGN_PARTS + 1 }, (_, i) => i + 1), quiet)).toMatchObject({ ok: false, status: 400 });
    expect(await signParts(db, null, uploadId, [1], quiet)).toMatchObject({ ok: false, status: 503 });
    expect(await signParts(db, direct, randomUUID(), [1], quiet)).toMatchObject({ ok: false, status: 404 });
    expect(await signParts(db, direct, "nope", [1], quiet)).toMatchObject({ ok: false, status: 400 });
  });

  it("the proxy route refuses parts of a direct upload (they'd be over the server's body limit)", async () => {
    const { uploadId } = await start();
    expect(await putPart(db, storage, uploadId, 1, bytes(PART_SIZE, 1), quiet)).toMatchObject({ ok: false, status: 409 });
  });

  it("the same file chosen again after the page went away goes on with the upload that's there", async () => {
    const name = `again-${run}.mov`;
    const first = await start({ name, role: "final" });
    expect((await start({ name })).uploadId).not.toBe(first.uploadId); // only when the picker asks for it
    const own = `${name}2`.replace(".mov2", "-b.mov");
    const mine = await start({ name: own, role: "final" });
    expect(await start({ name: own, resume: true, role: "raw", videoType: "yap", topic: "Patience" })).toMatchObject({ uploadId: mine.uploadId, resumed: true, direct: true, partSize: DIRECT_PART_SIZE });
    expect(await row(mine.uploadId)).toMatchObject({ role: "raw", video_type: "yap", topic: "Patience", status: "uploading" });
    for (const over of [{ size: size + 1 }, { mode: "proxy" }, { exampleFor: "gym-edit" }]) expect((await start({ name: own, resume: true, ...over })).resumed).toBeUndefined();
    // The hint: only what has been quiet for a moment; never one that was cancelled, is old, or belongs to an edit of Claude's.
    const hinted = async () => (await brokenOffUploads(db)).filter((b) => b === own).length;
    const before = await hinted();
    expect(before).toBe(0);
    await db.query("update uploads set updated_at = now() - interval '5 minutes' where id = $1", [mine.uploadId]);
    expect(await hinted()).toBe(before); // still running on a weak signal
    await db.query("update uploads set updated_at = now() - interval '11 minutes' where id = $1", [mine.uploadId]);
    expect(await hinted()).toBe(before + 1);
    await db.query("update uploads set updated_at = now() - interval '23 hours 30 minutes' where id = $1", [mine.uploadId]);
    expect(await hinted()).toBe(before);
    await db.query("update uploads set updated_at = now() - interval '11 minutes' where id = $1", [mine.uploadId]);
    const later = await start({ name: own });
    await db.query("update uploads set created_at = now() + interval '1 minute' where id = $1", [later.uploadId]);
    expect(await hinted()).toBe(1); // not twice, and a second try that's on its way changes nothing
    await db.query("update uploads set status = 'done' where id = $1", [later.uploadId]);
    expect(await hinted()).toBe(0);
    await db.query("update uploads set status = 'aborted' where id = $1", [later.uploadId]);
    await abortUpload(db, storage, mine.uploadId, quiet);
    expect(await hinted()).toBe(before);
  });

  it("storage doesn't know the upload any more: it's closed, and choosing the file again starts a new one", async () => {
    const name = `gone-${run}.mov`;
    const { uploadId } = await start({ name });
    const fails = (why: object) => ({ ...direct, listParts: async () => Promise.reject(Object.assign(new Error("x"), why)) });
    expect(await uploadedParts(db, fails({ name: "SlowDown", $metadata: { httpStatusCode: 503 } }), uploadId, quiet)).toMatchObject({ ok: false, status: 502 }); // not now: it stays open
    expect((await row(uploadId)).status).toBe("uploading");
    expect(await uploadedParts(db, fails({ name: "NoSuchUpload" }), uploadId, quiet)).toMatchObject({ ok: false, status: 410 });
    expect((await row(uploadId)).status).toBe("aborted");
    const other = await start({ name: `gone2-${run}.mov` });
    expect(await uploadedParts(db, fails({ name: "NotFound", $metadata: { httpStatusCode: 404 } }), other.uploadId, quiet)).toMatchObject({ ok: false, status: 410 });
    const again = await start({ name, resume: true });
    expect(again.uploadId).not.toBe(uploadId);
    expect(again.resumed).toBeUndefined();
  });

  it("resume: lists what R2 holds; complete checks R2 (not the client), then wakes the worker", async () => {
    // Autocommit pool (not the test transaction), so the NOTIFY is delivered; the row is left aborted (inert).
    const q = pool;
    const r = await startUpload(q, storage, { name: `take-${run}.mov`, size, type: "video/quicktime", videoType: "yap" }, quiet, direct);
    if (!r.ok) throw new Error(r.error);
    const { uploadId } = r;
    const u = (await q.query("select r2_key, s3_upload_id from uploads where id = $1", [uploadId])).rows[0];
    const put = (n: number, len: number) => storage.uploadPart(u.r2_key, u.s3_upload_id, n, bytes(len, n));
    const listener = await pool.connect();
    const got: string[] = [];
    listener.on("notification", (m) => {
      if (m.channel === INGEST_CHANNEL && m.payload) got.push(m.payload);
    });
    await listener.query(`listen ${INGEST_CHANNEL}`);
    try {
      await put(1, DIRECT_PART_SIZE);
      await put(3, 123);
      expect(await uploadedParts(q, direct, uploadId, quiet)).toEqual({ ok: true, partSize: DIRECT_PART_SIZE, parts: [{ n: 1, size: DIRECT_PART_SIZE }, { n: 3, size: 123 }] });
      expect(await completeUpload(q, storage, uploadId, quiet, direct)).toMatchObject({ ok: false, status: 400, error: expect.stringContaining("Parts missing: 2") });
      await put(2, DIRECT_PART_SIZE - 1); // wrong size
      expect(await completeUpload(q, storage, uploadId, quiet, direct)).toMatchObject({ ok: false, status: 400 });
      expect(got).toEqual([]);
      await put(2, DIRECT_PART_SIZE); // a re-sent part replaces it (S3 semantics)
      expect(await completeUpload(q, storage, uploadId, quiet, direct)).toEqual({ ok: true, status: "uploaded" });
      expect(storage.objects.get(u.r2_key)?.byteLength).toBe(size);
      for (let i = 0; i < 50 && !got.includes(uploadId); i++) await new Promise((res) => setTimeout(res, 20));
      expect(got).toEqual([uploadId]);
      expect(await completeUpload(q, storage, uploadId, quiet, direct)).toEqual({ ok: true, status: "uploaded" }); // idempotent, no second wake
      expect(got).toEqual([uploadId]);
    } finally {
      await listener.query(`unlisten ${INGEST_CHANNEL}`).catch(() => {});
      listener.release();
      await pool.query("update uploads set status = 'aborted', finished_at = now() where id = $1", [uploadId]);
    }
  });

  it("a storage error while listing refuses to complete (never trusts the client)", async () => {
    const { uploadId } = await start();
    direct.failList = true;
    try {
      expect(await completeUpload(db, storage, uploadId, quiet, direct)).toMatchObject({ ok: false, status: 502 });
      expect(await uploadedParts(db, direct, uploadId, quiet)).toMatchObject({ ok: false, status: 502 });
    } finally {
      direct.failList = false;
    }
  });

  it("route cores: sign and parts speak JSON, never cached", async () => {
    const { uploadId } = await start();
    const deps = { db, storage, direct, log: quiet };
    const s = await handleSign(deps, uploadId, new Request("http://x/sign", { method: "POST", body: JSON.stringify({ parts: [1] }) }));
    expect(s.status).toBe(200);
    expect(s.headers.get("cache-control")).toContain("no-store");
    expect(((await s.json()) as { urls: Array<{ n: number; url: string }> }).urls[0]!.n).toBe(1);
    expect((await handleSign(deps, uploadId, new Request("http://x/sign", { method: "POST", body: "nope" }))).status).toBe(400);
    const p = await handleParts(deps, uploadId);
    expect(await p.json()).toEqual({ partSize: DIRECT_PART_SIZE, parts: [] });
  });
});
