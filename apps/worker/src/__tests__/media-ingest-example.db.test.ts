import { randomUUID } from "node:crypto";
import { copyFileSync, writeFileSync } from "node:fs";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SCHEDULABLE_SQL } from "@autopilot/db";
import { EDIT_TEMPLATES, loadAutoEditPool, previewAutoPick, type QaResult } from "@autopilot/media";
import { loadReadyToPost } from "../../../web/lib/library/ready-to-post.js";
import { loadSortQueue } from "../../../web/lib/library/sort.js";
import { completeUpload, putPart, startUpload } from "../../../web/lib/uploads/data.js";
import { fakeStorage } from "../../../web/lib/uploads/__tests__/fake-storage.js";
import { parseUploadChoices } from "../../../web/lib/uploads/validate.js";
import { runMediaIngestOnce, type IngestRunner } from "../jobs/media-ingest.js";
import { isEligibleClip, loadLibraryClips } from "../jobs/weekly-draft.js";

/**
 * F33: "Style example (never posted)" on the Upload page is stored WITH the upload (uploads.example_for) and ingest
 * creates the library row already marked and archived in the same insert, so another creator's video is never an
 * ordinary unsorted clip, even if the page closes before Done. No picker, pool, Sort or Ready query returns it.
 * Real dev DB, one rolled-back transaction, the web's fake storage, a fake ffmpeg runner.
 */
const url = process.env.DATABASE_URL;
const quiet = () => {};
const runner: IngestRunner = {
  async strip(input: string, out: string) {
    copyFileSync(input, out);
    return { capturedAt: "2033-05-01T10:00:00.000Z" };
  },
  async probeClean() {
    return { probe: { width: 1080, height: 1920, fps: 30, durationS: 40, hasAudio: true, hasLocationTags: false } as never, locationKeys: [] as string[], deviceKeys: [] as string[] };
  },
  async posterAndFingerprint(_p: string, jpg: string) {
    writeFileSync(jpg, "jpg");
    return { posterOk: true, fingerprint: null as string | null };
  },
  async qa() {
    return { version: 2, issues: [], warnings: [] } as unknown as QaResult;
  },
};

describe("upload choices: an example", () => {
  it("keeps what it teaches (known values only) and is always a finished video", () => {
    expect(parseUploadChoices({ role: "raw", videoType: "workout", exampleFor: "split-breakdown" })).toEqual({ role: "final", videoType: "workout", topic: null, exampleFor: "split-breakdown" });
    expect(parseUploadChoices({ role: "raw", exampleFor: "banana" })).toMatchObject({ role: "raw", exampleFor: null });
    expect(parseUploadChoices({})).toMatchObject({ exampleFor: null });
  });
});

describe.skipIf(!url)("an uploaded style example (db)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  const run = randomUUID().slice(0, 8);
  const storage = fakeStorage();
  const upload = async (content: string, f: { exampleFor?: string; videoType?: string; role?: string } = {}) => {
    const body = new TextEncoder().encode(content);
    const s = await startUpload(db, storage, { name: `ex-${run}-${content.length}.mp4`, size: body.byteLength, type: "video/mp4", ...f }, quiet);
    if (!s.ok) throw new Error(s.error);
    expect(await putPart(db, storage, s.uploadId, 1, body, quiet)).toMatchObject({ ok: true });
    expect(await completeUpload(db, storage, s.uploadId, quiet)).toEqual({ ok: true, status: "uploaded" });
    return s.uploadId;
  };
  const ingest = (id: string) => runMediaIngestOnce({ db, storage, runner, hasFfmpeg: async () => true, onlyUploadIds: [id], log: quiet });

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

  it("is created marked and archived in the ingest insert; nothing that picks footage or posts returns it", async () => {
    const sortBefore = (await loadSortQueue(db as never, { limit: 1 })).total;
    const id = await upload(`example-bytes-${run}`, { exampleFor: "day-breakdown", videoType: "workout", role: "raw" });
    expect((await db.query(`select example_for, role from uploads where id = $1`, [id])).rows[0]).toEqual({ example_for: "day-breakdown", role: "final" });
    const r = await ingest(id);
    expect(r).toMatchObject({ kind: "done" });
    const mediaId = (r as { mediaId: string }).mediaId;
    expect((await db.query(`select example_for, lifecycle, role, video_type from media where id = $1`, [mediaId])).rows[0]).toEqual({
      example_for: "day-breakdown",
      lifecycle: "archived",
      role: "final",
      video_type: "workout",
    });
    // Every caller: weekly/daily rows, every auto-edit pool and auto-pick, Sort, Ready to post, the calendar predicate.
    const lib = await loadLibraryClips(db);
    expect(lib.some((x) => x.id === mediaId)).toBe(false);
    for (const template of EDIT_TEMPLATES) {
      expect(await loadAutoEditPool(db, { onlyIds: [mediaId], template }), template).toEqual([]);
      expect((await previewAutoPick(db, { onlyIds: [mediaId], template, timeZone: "UTC" })).poolSize, template).toBe(0);
    }
    expect((await loadSortQueue(db as never, { limit: 1 })).total).toBe(sortBefore);
    expect((await loadReadyToPost(db as never, new Date())).map((c) => c.mediaId)).not.toContain(mediaId);
    expect((await db.query(`select ${SCHEDULABLE_SQL("m")} as s from media m where m.id = $1`, [mediaId])).rows[0].s).toBe(false);
    expect(isEligibleClip({ id: mediaId, pillar: null, status: "ready", r2Key: "k", capturedAt: null, createdAt: "", supersededByKeptFix: false, undecidedFixCopy: false, role: "final", lifecycle: "ready", videoType: "workout", exampleFor: "day-breakdown" })).toBe(false);
  });

  it("the same bytes as an ordinary clip already in the library: that clip is marked (it IS the other creator's video)", async () => {
    const first = await upload(`same-bytes-${run}`, { videoType: "workout" });
    const a = await ingest(first);
    const mediaId = (a as { mediaId: string }).mediaId;
    expect((await db.query(`select example_for, lifecycle from media where id = $1`, [mediaId])).rows[0]).toEqual({ example_for: null, lifecycle: "new" });
    const again = await upload(`same-bytes-${run}`, { exampleFor: "gym-edit" });
    expect(await ingest(again)).toMatchObject({ kind: "duplicate", mediaId });
    expect((await db.query(`select example_for, lifecycle from media where id = $1`, [mediaId])).rows[0]).toEqual({ example_for: "gym-edit", lifecycle: "archived" });
  });
});
