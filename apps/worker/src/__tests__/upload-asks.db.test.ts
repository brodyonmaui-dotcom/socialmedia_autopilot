import { randomUUID } from "node:crypto";
import { copyFileSync, writeFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CLOUD_QUEUE_KEY, getCloudQueue, openAsks, type QaResult } from "@autopilot/media";
import { readSettingRow } from "@autopilot/media/src/settings-row.js";
import { UPLOAD_ASKS_KEY } from "@autopilot/media/src/upload-asks.js";
import { completeUpload, putPart } from "../../../web/lib/uploads/data.js";
import { handleAsk, handleStart } from "../../../web/lib/uploads/http.js";
import { fakeStorage } from "../../../web/lib/uploads/__tests__/fake-storage.js";
import { runMediaIngestOnce, type IngestRunner } from "../jobs/media-ingest.js";

/**
 * What the creator says about a video while it's still uploading reaches Claude's list the moment the video is in, once,
 * and an editing session may start then. Real dev DB, one rolled-back transaction, the web's fake storage, a fake ffmpeg.
 */
const url = process.env.DATABASE_URL;
const quiet = () => {};
const runner: IngestRunner = {
  async strip(input: string, out: string) {
    copyFileSync(input, out);
    return { capturedAt: "2033-05-01T10:00:00.000Z" };
  },
  async probeClean() {
    return { probe: { width: 1080, height: 1920, fps: 30, durationS: 200, hasAudio: true, hasLocationTags: false } as never, locationKeys: [] as string[], deviceKeys: [] as string[] };
  },
  async posterAndFingerprint(_p: string, jpg: string) {
    writeFileSync(jpg, "jpg");
    return { posterOk: true, fingerprint: null as string | null };
  },
  async qa() {
    return { version: 2, issues: [], warnings: [] } as unknown as QaResult;
  },
};

describe.skipIf(!url)("what Claude should make of an upload (db)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  const storage = fakeStorage();
  const run = randomUUID().slice(0, 8);
  const startEditor = vi.fn(async () => {});
  const post = (body: unknown) => new Request("http://x", { method: "POST", body: JSON.stringify(body) });
  const ask = async (uploadId: string, style: string, words: string) => {
    const r = await handleAsk({ db, startEditor }, post({ uploadId, style, words }));
    return { status: r.status, ...((await r.json()) as { listed?: boolean; error?: string }) };
  };
  const begin = async (content: string, more: object = {}) => {
    const size = new TextEncoder().encode(content).byteLength;
    const r = await handleStart({ db, storage, log: quiet }, post({ name: `talk-${run}.mov`, size, type: "video/quicktime", role: "raw", videoType: "yap", mode: "direct", ...more }));
    expect(r.status).toBe(200);
    return ((await r.json()) as { uploadId: string }).uploadId;
  };
  const arrive = async (id: string, content: string) => {
    expect(await putPart(db, storage, id, 1, new TextEncoder().encode(content), quiet)).toMatchObject({ ok: true });
    expect(await completeUpload(db, storage, id, quiet)).toMatchObject({ ok: true });
    return (await runMediaIngestOnce({ db, storage, runner, hasFfmpeg: async () => true, onlyUploadIds: [id], startEditor, log: quiet })) as { kind: string; mediaId: string };
  };
  const list = async () => (await openAsks(db)).map((a) => ({ id: a.id, style: a.style, words: a.words, clipIds: a.clipIds }));

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    db = await pool.connect();
    await db.query("begin");
  });
  beforeEach(async () => {
    startEditor.mockClear();
    await db.query(`delete from settings where key in ($1, $2)`, [CLOUD_QUEUE_KEY, UPLOAD_ASKS_KEY]);
  });
  afterAll(async () => {
    if (db) {
      await db.query("rollback");
      db.release();
    }
    await pool?.end();
  });

  it("said with the upload: on the list as soon as it's in, and the editor may start", async () => {
    const id = await begin(`a-${run}`, { ask: { style: "talking", words: " Keep the part about sleep. " } });
    expect(await list()).toEqual([]);
    const r = await arrive(id, `a-${run}`);
    expect(r.kind).toBe("done");
    expect(await list()).toEqual([{ id, style: "talking", words: "Keep the part about sleep.", clipIds: [r.mediaId] }]);
    expect(startEditor).toHaveBeenCalledTimes(1);
    expect(await readSettingRow(db, UPLOAD_ASKS_KEY)).toEqual([]);
  });

  it("said, changed, taken back while it goes up: only the last word counts", async () => {
    const id = await begin(`b-${run}`);
    expect(await ask(id, "talking", "Long version")).toEqual({ status: 200, listed: false });
    expect(await ask(id, "", "Short version")).toEqual({ status: 200, listed: false });
    const other = await begin(`c-${run}`, { name: `other-${run}.mov` });
    await ask(other, "talking", "Never mind");
    await ask(other, "", " ");
    const r = await arrive(id, `b-${run}`);
    await arrive(other, `c-${run}`);
    expect(await list()).toEqual([{ id, style: null, words: "Short version", clipIds: [r.mediaId] }]);
    expect(startEditor).toHaveBeenCalledTimes(1);
  });

  it("said after it's in: on the list at once; said again, the same request changes", async () => {
    const id = await begin(`d-${run}`);
    const r = await arrive(id, `d-${run}`);
    expect(await list()).toEqual([]);
    expect(startEditor).not.toHaveBeenCalled();
    expect(await ask(id, "talking", "One minute")).toEqual({ status: 200, listed: true });
    expect(await ask(id, "talking", "Half a minute")).toEqual({ status: 200, listed: true });
    expect(await list()).toEqual([{ id, style: "talking", words: "Half a minute", clipIds: [r.mediaId] }]);
    expect(startEditor).toHaveBeenCalledTimes(2);
  });

  it("taken off the list and asked again: one request, open", async () => {
    const id = await begin(`e-${run}`);
    await arrive(id, `e-${run}`);
    await ask(id, "talking", "One minute");
    const q = await getCloudQueue(db);
    await db.query(`update settings set value = $2::jsonb where key = $1`, [CLOUD_QUEUE_KEY, JSON.stringify({ ...q, asks: q.asks.map((a) => ({ ...a, gone: true })) })]);
    expect(await list()).toEqual([]);
    await ask(id, "talking", "After all");
    expect((await getCloudQueue(db)).asks.map((a) => [a.id, a.words, a.gone])).toEqual([[id, "After all", false]]);
  });

  it("the same video is in the library already: Claude gets that clip", async () => {
    const first = await arrive(await begin(`f-${run}`), `f-${run}`);
    const again = await begin(`f-${run}`, { ask: { style: "", words: "The funny part" } });
    expect(await arrive(again, `f-${run}`)).toMatchObject({ kind: "duplicate", mediaId: first.mediaId });
    expect(await list()).toEqual([{ id: again, style: null, words: "The funny part", clipIds: [first.mediaId] }]);
  });

  it("refuses what can't be edited, in plain words", async () => {
    expect(await ask("nope", "talking", "x")).toMatchObject({ status: 400 });
    expect(await ask(randomUUID(), "talking", "x")).toMatchObject({ status: 400, error: "That upload wasn't found." });
    const example = await begin(`g-${run}`, { exampleFor: "talking" });
    expect(await ask(example, "talking", "x")).toMatchObject({ status: 400, error: expect.stringMatching(/style example/) });
    const id = await begin(`h-${run}`);
    await db.query(`update uploads set status = 'failed' where id = $1`, [id]);
    expect(await ask(id, "talking", "x")).toMatchObject({ status: 400, error: expect.stringMatching(/Upload the video again/) });
  });

  it("its note never costs the video: it's in the library whatever happens to the list", async () => {
    const id = await begin(`i-${run}`, { ask: { style: "talking", words: "x" } });
    startEditor.mockRejectedValueOnce(new Error("no answer"));
    expect((await arrive(id, `i-${run}`)).kind).toBe("done");
    expect(await list()).toHaveLength(1);
  });
});
