import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  acceptStyleProposal,
  AUTO_EDIT_MIN_QUEUE_DEFAULT,
  autoEditStatus,
  countReviewItems,
  DEFAULT_STYLES,
  getAutoEditMinQueue,
  getStyle,
  getStyleLearn,
  listAutoEditJobs,
  previewAutoPick,
  queueAutoEdit,
  queueAutoPick,
  requestStyleLearn,
  setAutoEditDaily,
  setAutoEditMinQueue,
  setStyle,
  type MediaStorage,
} from "@autopilot/media";
import { runAutoEditPlanOnce, runStyleLearnOnce, type AutoEditRunner } from "../jobs/auto-edit.js";

/**
 * The auto-edit db helpers the web's /review and /styles call (packages/media auto-edit-store.ts) and the daily
 * top-up, against the dev DB inside ONE rolled-back transaction. The pool is narrowed to this file's clips
 * (onlyIds), so the dev seed's library doesn't matter.
 */
const url = process.env.DATABASE_URL;

describe.skipIf(!url)("auto-edit store (db)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  const run = randomUUID().slice(0, 8);
  const dir = mkdtempSync(join(tmpdir(), "autopilot-autoedit-store-"));
  const ids: Record<string, string> = {};
  const clip = async (tag: string, o: { type?: string | null; pillar?: string; at: string; lifecycle?: string; folder?: string; role?: string }) => {
    const r = await db.query(
      `insert into media (content_hash, source_path, r2_key, duration_s, pillar, status, role, lifecycle, video_type, captured_at, folder, poster_key)
       values ($1, $2, $3, 20, $4, 'ready', $5, $6, $7, $8, $9, $10) returning id`,
      [`dbt-aes-${tag}-${run}`, `${tag}.MOV`, `library/dbt-aes-${tag}-${run}.mp4`, o.pillar ?? null, o.role ?? "raw", o.lifecycle ?? "new", o.type === undefined ? "workout" : o.type, o.at, o.folder ?? null, `posters/${tag}.jpg`],
    );
    ids[tag] = String(r.rows[0].id);
    return ids[tag]!;
  };

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    db = await pool.connect();
    await db.query("begin");
    // Session A (Feb 3, morning): 3 raw workout takes + 1 unsorted finished clip the creator typed Workout, + 1 raw
    // physique take. Session B (Feb 3, evening, > 3 h later): 2 raw takes.
    for (const [i, t] of ["08:00", "08:05", "08:10", "08:20"].entries()) await clip(`a${i}`, { at: `2031-02-03T${t}:00Z`, role: i === 3 ? "final" : "raw", pillar: "gym" });
    await clip("aphys", { at: "2031-02-03T08:30:00Z", type: "physique" });
    await clip("b0", { at: "2031-02-03T18:00:00Z" });
    await clip("b1", { at: "2031-02-03T18:05:00Z" });
    // Never in the montage pool: trading (F33's talking template takes it), a posted clip, an example video, an untyped non-gym clip, a pillar-only guess
    // (final, new, pillar gym, no type: what 0019 made of the old library), a typed clip filed Ready to post, an
    // untyped raw take (auto-pick never guesses a type).
    await clip("trade", { at: "2031-02-03T08:01:00Z", type: "trading" });
    await clip("posted", { at: "2031-02-03T08:02:00Z", lifecycle: "posted", role: "final" });
    await clip("other", { at: "2031-02-03T08:03:00Z", type: null, pillar: "meal" });
    await clip("example", { at: "2031-02-03T08:04:00Z", role: "final" });
    await db.query(`update media set example_for = 'workout' where id = $1`, [ids.example]);
    await clip("guess", { at: "2031-02-03T08:06:00Z", role: "final", type: null, pillar: "gym" });
    await clip("readyc", { at: "2031-02-03T08:07:00Z", role: "final", lifecycle: "ready" });
    await clip("rawguess", { at: "2031-02-03T08:08:00Z", type: null, pillar: "gym" });
  });
  afterAll(async () => {
    if (db) {
      await db.query("rollback");
      db.release();
    }
    await pool?.end();
    rmSync(dir, { recursive: true, force: true });
  });
  const all = () => Object.values(ids);

  it("styles: defaults until saved; setStyle validates bounds, type and the sound", async () => {
    expect(await getStyle(db, "workout")).toEqual(DEFAULT_STYLES.workout);
    const bad = await setStyle(db, "workout", { ...DEFAULT_STYLES.workout, maxClips: 20 });
    expect(bad).toMatchObject({ ok: false });
    expect(await setStyle(db, "workout", DEFAULT_STYLES.physique)).toMatchObject({ ok: false, error: expect.stringMatching(/other video type/) });
    expect(await setStyle(db, "workout", { ...DEFAULT_STYLES.workout, music: { mode: "library", soundId: randomUUID(), volume: 1 } })).toMatchObject({ ok: false, error: expect.stringMatching(/sound/) });
    const ok = await setStyle(db, "workout", { ...DEFAULT_STYLES.workout, maxClips: 4 });
    expect(ok).toMatchObject({ ok: true, changes: [expect.objectContaining({ field: "maxClips" })] });
    expect((await getStyle(db, "workout")).maxClips).toBe(4);
    expect(await getStyle(db, "physique")).toEqual(DEFAULT_STYLES.physique);
  });

  it("auto_edit_min_queue: default 4, 0 = off, bounded", async () => {
    expect(await getAutoEditMinQueue(db)).toBe(AUTO_EDIT_MIN_QUEUE_DEFAULT);
    expect(await setAutoEditMinQueue(db, 21)).toMatchObject({ ok: false });
    expect(await setAutoEditMinQueue(db, 0)).toEqual({ ok: true, value: 0 });
    expect(await getAutoEditMinQueue(db)).toBe(0);
    expect(await runAutoEditPlanOnce(db, { onlyIds: all() })).toMatchObject({ skipped: "off", queued: 0 });
  });

  it("preview: one workout edit for the 4-clip session (first maxClips), one physique edit; the 2-clip session and the excluded clips make none", async () => {
    const p = await previewAutoPick(db, { onlyIds: all(), timeZone: "UTC" });
    expect(p.poolSize).toBe(7);
    expect(p.edits.map((e) => [e.videoType, e.clips.map((c) => c.name)])).toEqual([
      ["workout", ["a0.MOV", "a1.MOV", "a2.MOV", "a3.MOV"]],
      ["physique", ["aphys.MOV"]],
    ]);
    expect(p.edits[0]).toMatchObject({ day: "2031-02-03", folder: null });
    expect(p.edits[0]!.clips[0]!.posterUrl).toBe(`/app/media/poster/${ids.a0}`);
  });

  it("queueAutoEdit refuses bad picks; a double tap returns the waiting request", async () => {
    expect(await queueAutoEdit(db, { videoType: "yap" as never, sourceIds: [ids.b0!] })).toMatchObject({ ok: false });
    expect(await queueAutoEdit(db, { videoType: "workout", sourceIds: [] })).toMatchObject({ ok: false });
    expect(await queueAutoEdit(db, { videoType: "workout", sourceIds: ["nope"] })).toMatchObject({ ok: false });
    expect(await queueAutoEdit(db, { videoType: "workout", sourceIds: [ids.posted!] })).toMatchObject({ ok: false, error: expect.stringMatching(/posted/) });
    expect(await queueAutoEdit(db, { videoType: "workout", sourceIds: [ids.example!] })).toMatchObject({ ok: false, error: expect.stringMatching(/example/) });
    expect(await queueAutoEdit(db, { videoType: "workout", sourceIds: [ids.readyc!] })).toMatchObject({ ok: false, error: expect.stringMatching(/Ready to post/) });
    expect(await queueAutoEdit(db, { videoType: "workout", sourceIds: [ids.guess!] })).toMatchObject({ ok: false, error: expect.stringMatching(/without a Workout or Physique type/) });
    expect(await queueAutoEdit(db, { videoType: "workout", sourceIds: [ids.trade!] })).toMatchObject({ ok: false, error: expect.stringMatching(/Trading/) });
    expect(await queueAutoEdit(db, { videoType: "workout", sourceIds: [ids.b0!], style: DEFAULT_STYLES.physique })).toMatchObject({ ok: false });
    const a = await queueAutoEdit(db, { videoType: "workout", sourceIds: [ids.b0!, ids.b1!] });
    const b = await queueAutoEdit(db, { videoType: "workout", sourceIds: [ids.b1!, ids.b0!] });
    expect(a).toMatchObject({ ok: true, existing: false });
    expect(b).toMatchObject({ ok: true, existing: true, id: (a as { id: string }).id });
    const st = await autoEditStatus(db, [(a as { id: string }).id]);
    expect(st[0]).toMatchObject({ status: "queued", videoType: "workout", origin: "manual", sourceCount: 2 });
    expect((await listAutoEditJobs(db)).some((j) => j.id === (a as { id: string }).id)).toBe(true);
    // Queued requests hold their sources: session B is out of the pool now.
    expect((await previewAutoPick(db, { onlyIds: all() })).poolSize).toBe(5);
  });

  it("daily top-up: queues auto-pick edits up to auto_edit_min_queue; nothing when Review + Ready is full", async () => {
    // The F27 montage top-up only. F33's defaults (montage off; day breakdown, gym edit, split, talking on) would
    // make a gym edit of session B and a talking edit of the trading take, and each template skips itself when the
    // whole DB holds one made in the last 20 h, so the result would depend on the dev DB. Templates:
    // auto-edit-templates.db.test.ts. (Inside this test's transaction: rolled back.)
    expect(await setAutoEditDaily(db, { dayBreakdown: false, gymEdit: false, splitWeekly: false, talking: false, montage: true })).toMatchObject({ ok: true });
    const have = Number(
      (
        await db.query(
          `select (select count(*) from media m where m.role = 'final' and m.lifecycle in ('review','ready') and m.status <> 'archived')::int + (select count(*) from auto_edits where status in ('queued','running'))::int as n`,
        )
      ).rows[0].n,
    );
    await setAutoEditMinQueue(db, Math.min(20, have + 5));
    const r = await runAutoEditPlanOnce(db, { onlyIds: all(), timeZone: "UTC" });
    if (have + 5 > 20) return; // a dev DB with a big queue: the bound wins, nothing to assert
    expect(r).toMatchObject({ have, queued: 2, skipped: null });
    const rows = (await db.query(`select video_type, origin, cardinality(source_ids) as n from auto_edits where origin = 'top-up' and source_ids && $1::uuid[] order by video_type`, [all()])).rows;
    expect(rows).toEqual([
      { video_type: "physique", origin: "top-up", n: 1 },
      { video_type: "workout", origin: "top-up", n: 4 },
    ]);
    // Their sources are held: a second run finds nothing left to pick.
    expect(await runAutoEditPlanOnce(db, { onlyIds: all() })).toMatchObject({ queued: 0, skipped: "no-clips" });
    expect((await queueAutoPick(db, { onlyIds: all() })).queued).toEqual([]);
    expect(await countReviewItems(db)).toBeGreaterThanOrEqual(0);
  });

  it("learn from examples: request marks the examples, the worker measures (fake), Use these saves the style", async () => {
    expect(await requestStyleLearn(db, "physique", [])).toMatchObject({ ok: false });
    expect(await requestStyleLearn(db, "physique", [randomUUID()])).toMatchObject({ ok: false });
    expect(await requestStyleLearn(db, "physique", [ids.example!])).toEqual({ ok: true });
    expect((await db.query(`select example_for from media where id = $1`, [ids.example])).rows[0].example_for).toBe("physique");
    expect(await getStyleLearn(db, "physique")).toMatchObject({ status: "queued", exampleIds: [ids.example] });
    expect(await acceptStyleProposal(db, "physique")).toMatchObject({ ok: false });

    const ex = join(dir, "ex.mp4");
    writeFileSync(ex, "example");
    const storage: MediaStorage = { download: async (_k, to) => copyFileSync(ex, to), upload: async () => {} };
    const runner = {
      example: async () => ({ durationS: 9, cuts: [3, 6], shotLengths: [3, 3, 3], motionMean: 0.6, audio: { kind: "music", speechRatio: 0, silentRatio: 0, pausesPerMin: 0, heuristic: true } }),
    } as unknown as AutoEditRunner;
    const r = await runStyleLearnOnce({ db, storage, runner, hasFfmpeg: async () => true, log: () => {} });
    expect(r).toMatchObject({ kind: "done", type: "physique" });
    const st = await getStyleLearn(db, "physique");
    expect(st).toMatchObject({ status: "done", description: null, measured: { examples: 1, shotsPerVideo: 3 } });
    expect(st!.proposed).toMatchObject({ type: "physique", pick: "steady", maxClips: 3, originalVolume: 0.15 });
    expect(st!.changes!.length).toBeGreaterThan(0);
    expect(await runStyleLearnOnce({ db, storage, runner, hasFfmpeg: async () => true })).toEqual({ kind: "idle" });
    const saved = await acceptStyleProposal(db, "physique");
    expect(saved).toMatchObject({ ok: true });
    expect(await getStyle(db, "physique")).toEqual(st!.proposed);
    expect((await getStyleLearn(db, "physique"))!.acceptedAt).toBeTruthy();
    // Examples never become sources.
    expect((await previewAutoPick(db, { onlyIds: [ids.example!] })).poolSize).toBe(0);
  });
});
