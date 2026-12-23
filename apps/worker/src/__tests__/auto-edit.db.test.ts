import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEFAULT_STYLES,
  discardAutoEdit,
  listReviewItems,
  loadAutoEditPool,
  parseEdl,
  queueAutoEdit,
  redoAutoEdit,
  runChecked,
  type EditStyle,
  type MediaStorage,
  type QaResult,
} from "@autopilot/media";
import { ffmpegAutoEditRunner, runAutoEditOnce, type AutoEditRunner } from "../jobs/auto-edit.js";

/**
 * The auto-edit job (F27) against the dev DB (DATABASE_URL, migrated through 0020) inside ONE rolled-back
 * transaction, with fake storage (a local folder). When ffmpeg is installed the render is REAL: 3 generated clips
 * + a 120 BPM click track → motion profiles → beat-cut plan → runEdl → QA → poster. Without ffmpeg a fake runner
 * stands in. Checks the media row (final, review, typed, derived from the first source), the media_edits link,
 * the caches (motion, beats), the lifecycle guard, Redo and Discard.
 */
const url = process.env.DATABASE_URL;
const HAS_FFMPEG = ["ffmpeg", "ffprobe"].every((b) => !spawnSync(b, ["-version"], { stdio: "ignore" }).error);

describe.skipIf(!url)("auto-edit job (db, fake storage, real ffmpeg when present)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  const run = randomUUID().slice(0, 8);
  const dir = mkdtempSync(join(tmpdir(), "autopilot-autoedit-db-"));
  const objects = new Map<string, string>();
  const uploads: string[] = [];
  const storage: MediaStorage = {
    async download(key, to) {
      const from = objects.get(key);
      if (!from) throw new Error(`no such object ${key}`);
      copyFileSync(from, to);
    },
    async upload(key, from) {
      const keep = join(dir, `up-${uploads.length}`);
      copyFileSync(from, keep);
      objects.set(key, keep);
      uploads.push(key);
    },
  };
  // Fast fake runner (used without ffmpeg, and for Redo): fixed profiles, a copied "render".
  const fakeRunner: AutoEditRunner = {
    motion: async () => ({ v: 1, fps: 10, motion: Array.from({ length: 80 }, (_, i) => (i > 20 && i < 60 ? 8 : 1)), luma: Array(80).fill(100), durationS: 8 }),
    beats: async () => ({ v: 1, bpm: 120, beats: Array.from({ length: 60 }, (_, i) => 0.25 + i * 0.5), confidence: 0.9 }),
    async render(_edl, inputs) {
      copyFileSync(inputs.clipPaths[0]!, inputs.outPath);
      writeFileSync(inputs.outPath, `render-${run}-${randomUUID()}`, { flag: "a" });
      return { outPath: inputs.outPath, durationS: 6, after: { durationS: 6, loudnessLufs: -14, videoCodec: "h264", width: 1080, height: 1920, sizeBytes: 10 } };
    },
    qa: async () => ({ version: 2, issues: [], warnings: [], probe: { durationS: 6, width: 1080, height: 1920, hasAudio: true, fps: 30 } }) as unknown as QaResult,
    poster: async (_p, jpg) => writeFileSync(jpg, "jpg"),
    example: async () => {
      throw new Error("not used");
    },
  };
  const deps = (runner: AutoEditRunner, ids: string[]) => ({ db, storage, runner, hasFfmpeg: async () => true, log: () => {}, onlyIds: ids, fingerprint: async () => null });
  let sources: string[] = [];
  let soundId: string;
  const ff = async (args: string[]) => {
    const r = await runChecked("ffmpeg", ["-v", "error", "-y", ...args], { timeoutMs: 60_000 });
    if (r.code !== 0) throw new Error(r.stderr.slice(-300));
  };

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    db = await pool.connect();
    await db.query("begin");
    for (const k of [0, 1, 2]) {
      const p = join(dir, `clip-${k}.mp4`);
      if (HAS_FFMPEG) {
        // 8 s: still for 2 s, a box doing "reps" for 4 s, still again; gym-noise tone.
        await ff([
          "-f", "lavfi", "-i", `color=c=0x405060:s=270x480:r=30:d=8`,
          "-f", "lavfi", "-i", `color=c=0xe0e0e0:s=80x130:r=30:d=8`,
          "-f", "lavfi", "-i", `sine=f=${220 + k * 60}:d=8:sample_rate=48000`,
          "-filter_complex", `[0:v][1:v]overlay=x=95:y='if(between(t,2,6),175+120*sin(2*PI*1.2*t),175)'[v]`,
          "-map", "[v]", "-map", "2:a", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", p,
        ]); // prettier-ignore
      } else writeFileSync(p, `clip-${k}-${run}`);
      objects.set(`library/dbt-ae-${k}-${run}.mp4`, p);
    }
    const snd = join(dir, "click.m4a");
    if (HAS_FFMPEG) await ff(["-f", "lavfi", "-i", "aevalsrc='if(gte(t,0.25)*lt(mod(t-0.25,0.5),0.015),0.8*sin(2*PI*1500*t),0)':s=44100:d=30", "-c:a", "aac", snd]);
    else writeFileSync(snd, "sound");
    objects.set(`sounds/dbt-ae-${run}.m4a`, snd);
    soundId = (await db.query(`insert into sounds (name, r2_key, duration_s) values ('click', $1, 30) returning id`, [`sounds/dbt-ae-${run}.m4a`])).rows[0].id;
    for (const k of [0, 1, 2]) {
      const r = await db.query(
        `insert into media (content_hash, source_path, r2_key, duration_s, width, height, pillar, status, role, lifecycle, video_type, captured_at)
         values ($1, $2, $3, 8, 270, 480, 'gym', 'ready', 'raw', 'new', 'workout', $4) returning id`,
        [`dbt-ae-${k}-${run}`, `IMG_${k}.MOV`, `library/dbt-ae-${k}-${run}.mp4`, `2031-02-0${3 - k}T10:00:00Z`],
      );
      sources.push(String(r.rows[0].id));
    }
  }, 120_000);

  afterAll(async () => {
    if (db) {
      await db.query("rollback");
      db.release();
    }
    await pool?.end();
    rmSync(dir, { recursive: true, force: true });
  });

  const style: EditStyle = { ...DEFAULT_STYLES.workout, lengthS: [5, 6], shotS: [1, 1.5], maxClips: 3, music: { mode: "library", soundId: "", volume: 0.6 } as never };
  let resultId = "";

  it("makes a beat-cut edit: final + review + typed media row, media_edits kind 'auto', caches, nothing on the calendar", async () => {
    const st: EditStyle = { ...style, music: { mode: "library", soundId, volume: 0.6 } };
    const q = await queueAutoEdit(db, { videoType: "workout", sourceIds: sources, style: st, seed: 1234 });
    expect(q.ok).toBe(true);
    if (!q.ok) return;
    const r = await runAutoEditOnce(deps(HAS_FFMPEG ? ffmpegAutoEditRunner : fakeRunner, [q.id]));
    expect(r.kind, JSON.stringify(r)).toBe("done");
    if (r.kind !== "done") return;
    resultId = r.mediaId;

    const m = (await db.query(`select * from media where id = $1`, [r.mediaId])).rows[0];
    expect(m).toMatchObject({ role: "final", lifecycle: "review", video_type: "workout", folder: "Auto edits", status: "ready" });
    expect(sources).toContain(m.derived_from);
    expect(m.derived_from).toBe(r.edl.clips[0]!.mediaId);
    expect(m.r2_key).toMatch(/^library\/[0-9a-f]{64}\.mp4$/);
    expect(uploads).toContain(m.r2_key);

    const e = (await db.query(`select * from media_edits where result_media_id = $1`, [r.mediaId])).rows;
    expect(e).toHaveLength(1);
    expect(e[0]).toMatchObject({ kind: "auto", status: "done", source_media_id: m.derived_from, sound_id: soundId });
    const edl = parseEdl(e[0].params);
    expect(edl.ok).toBe(true);
    expect(r.edl.sound?.soundId).toBe(soundId);
    expect(r.edl.texts[0]?.text).toBeTruthy();
    expect(r.edl.clips.every((c) => sources.includes(c.mediaId))).toBe(true);

    const a = (await db.query(`select * from auto_edits where id = $1`, [q.id])).rows[0];
    expect(a).toMatchObject({ status: "done", result_media_id: r.mediaId, error: null });
    expect([...a.source_ids].sort()).toEqual([...new Set(r.edl.clips.map((c) => c.mediaId))].sort());

    // Caches: a motion profile per measured source, the sound's beat grid.
    const mot = (await db.query(`select count(distinct media_id)::int as n from media_analysis where media_id = any($1::uuid[]) and summary ? 'motion'`, [sources])).rows[0].n;
    expect(mot).toBe(3);
    const s = (await db.query(`select bpm, beats from sounds where id = $1`, [soundId])).rows[0];
    expect(Math.abs(Number(s.bpm) - 120)).toBeLessThanOrEqual(1);
    expect(s.beats.beats.length).toBeGreaterThan(10);

    // Nothing scheduled, and the lifecycle guard refuses scheduling a review video.
    expect((await db.query(`select count(*)::int as n from batch_items where media_id = $1`, [r.mediaId])).rows[0].n).toBe(0);
    const batch = (await db.query(`insert into batches (week_start, status) values ('2031-02-03', 'draft') returning id`)).rows[0].id;
    await db.query("savepoint s");
    await expect(db.query(`insert into batch_items (batch_id, media_id, platform, scheduled_for, status) values ($1, $2, 'instagram', now(), 'draft')`, [batch, r.mediaId])).rejects.toMatchObject({ code: "AP001" });
    await db.query("rollback to savepoint s");

    // Review lists it with its hook and EDL; the sources are held (not in the pool).
    const items = await listReviewItems(db, { mediaIds: [r.mediaId] });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ autoEditId: q.id, videoType: "workout", hook: r.edl.texts[0]!.text, musicMode: "library", tiktokAsDraft: false, redo: null });
    expect(await loadAutoEditPool(db, { onlyIds: sources })).toHaveLength(sources.length - a.source_ids.length);
  }, 300_000);

  it("Redo: a new seed, same sources; the old video leaves Review once the new one is done", async () => {
    const q = await redoAutoEdit(db, resultId);
    expect(q.ok).toBe(true);
    if (!q.ok) return;
    expect((await redoAutoEdit(db, resultId)).ok && (await redoAutoEdit(db, resultId) as { id: string }).id).toBe(q.id); // double tap
    expect((await listReviewItems(db, { mediaIds: [resultId] }))[0]!.redo).toMatchObject({ byClaude: false, words: null });
    const row = (await db.query(`select origin, replaces, seed from auto_edits where id = $1`, [q.id])).rows[0];
    expect(row).toMatchObject({ origin: "redo" });
    expect(row.seed).not.toBe(1234);
    const r = await runAutoEditOnce(deps(fakeRunner, [q.id]));
    expect(r.kind).toBe("done");
    if (r.kind !== "done") return;
    expect((await db.query(`select lifecycle from media where id = $1`, [resultId])).rows[0].lifecycle).toBe("archived");
    expect((await db.query(`select lifecycle from media where id = $1`, [r.mediaId])).rows[0].lifecycle).toBe("review");
    resultId = r.mediaId;
  }, 120_000);

  it("Discard archives the video and frees its sources; posting an edit marks raw sources used", async () => {
    expect(await discardAutoEdit(db, resultId)).toEqual({ ok: true });
    expect((await db.query(`select lifecycle from media where id = $1`, [resultId])).rows[0].lifecycle).toBe("archived");
    expect(await loadAutoEditPool(db, { onlyIds: sources })).toHaveLength(3);
    expect(await discardAutoEdit(db, resultId)).toEqual({ ok: true }); // idempotent

    // A fresh edit, approved and published: the lifecycle sync (0019) marks its raw sources used.
    const q = await queueAutoEdit(db, { videoType: "workout", sourceIds: sources, style: { ...style, music: { mode: "none" } }, seed: 99 });
    if (!q.ok) throw new Error(q.error);
    const r = await runAutoEditOnce(deps(fakeRunner, [q.id]));
    if (r.kind !== "done") throw new Error(JSON.stringify(r));
    await db.query(`update media set lifecycle = 'ready' where id = $1`, [r.mediaId]); // Approve
    const batch = (await db.query(`insert into batches (week_start, status) values ('2031-02-10', 'draft') returning id`)).rows[0].id;
    const item = (await db.query(`insert into batch_items (batch_id, media_id, platform, scheduled_for, status) values ($1, $2, 'youtube', now(), 'draft') returning id`, [batch, r.mediaId])).rows[0].id;
    await db.query(`update batch_items set status = 'published' where id = $1`, [item]);
    const used = [...new Set(r.edl.clips.map((c) => c.mediaId))];
    const life = (await db.query(`select id, lifecycle from media where id = any($1::uuid[])`, [used])).rows;
    expect(life.every((x) => x.lifecycle === "used")).toBe(true);
    expect((await db.query(`select lifecycle from media where id = $1`, [r.mediaId])).rows[0].lifecycle).toBe("posted");
  }, 120_000);

  const freshClip = async (tag: string, role: "raw" | "final", type: string | null = "workout") =>
    (
      await db.query(
        `insert into media (content_hash, source_path, r2_key, duration_s, status, role, lifecycle, video_type, pillar) values ($1, $2, $3, 8, 'ready', $4, 'new', $5, 'gym') returning id`,
        [`dbt-ae-${tag}-${run}`, `${tag}.MOV`, `library/dbt-ae-0-${run}.mp4`, role, type],
      )
    ).rows[0].id as string;

  it("the finish is ONE transaction: a failure between its steps leaves no Review video, the request failed, the sources free", async () => {
    const a = await freshClip("tx-a", "raw");
    const b = await freshClip("tx-b", "raw");
    const q = await queueAutoEdit(db, { videoType: "workout", sourceIds: [a, b], style: { ...style, music: { mode: "none" } }, seed: 77 });
    if (!q.ok) throw new Error(q.error);
    const steps: string[] = [];
    const r = await runAutoEditOnce({
      ...deps(fakeRunner, [q.id]),
      onStep: (step) => {
        steps.push(step);
        if (step === "media-edit") throw new Error("injected failure");
      },
    });
    expect(steps).toEqual(["media-row", "media-edit"]);
    expect(r).toMatchObject({ kind: "failed" });
    expect((await db.query(`select status, result_media_id from auto_edits where id = $1`, [q.id])).rows[0]).toEqual({ status: "failed", result_media_id: null });
    expect((await db.query(`select count(*)::int as n from media where source_path = $1`, [`workout-auto-${q.id.slice(0, 8)}.mp4`])).rows[0].n).toBe(0);
    expect((await db.query(`select count(*)::int as n from media_edits where kind = 'auto' and source_media_id = any($1::uuid[])`, [[a, b]])).rows[0].n).toBe(0);
    expect((await loadAutoEditPool(db, { onlyIds: [a, b] })).map((c) => c.mediaId).sort()).toEqual([a, b].sort());
  }, 60_000);

  it("an unsorted FINISHED clip typed Workout: once its auto edit is posted it is 'used' and can't be scheduled", async () => {
    const src = await freshClip("final-src", "final");
    const other = await freshClip("final-src2", "raw");
    expect((await loadAutoEditPool(db, { onlyIds: [src] })).length).toBe(1);
    const q = await queueAutoEdit(db, { videoType: "workout", sourceIds: [src, other], style: { ...style, music: { mode: "none" } }, seed: 78 });
    if (!q.ok) throw new Error(q.error);
    const r = await runAutoEditOnce(deps(fakeRunner, [q.id]));
    if (r.kind !== "done") throw new Error(JSON.stringify(r));
    expect(r.edl.clips.some((c) => c.mediaId === src)).toBe(true);
    await db.query(`update media set lifecycle = 'ready' where id = $1`, [r.mediaId]); // Approve
    const batch = (await db.query(`insert into batches (week_start, status) values ('2031-02-17', 'draft') returning id`)).rows[0].id;
    const item = (await db.query(`insert into batch_items (batch_id, media_id, platform, scheduled_for, status) values ($1, $2, 'tiktok', now(), 'draft') returning id`, [batch, r.mediaId])).rows[0].id;
    await db.query(`update batch_items set status = 'published' where id = $1`, [item]);
    expect((await db.query(`select role, lifecycle from media where id = $1`, [src])).rows[0]).toEqual({ role: "final", lifecycle: "used" });
    await db.query("savepoint s2");
    await expect(db.query(`insert into batch_items (batch_id, media_id, platform, scheduled_for, status) values ($1, $2, 'instagram', now(), 'draft')`, [batch, src])).rejects.toMatchObject({ code: "AP001" });
    await db.query("rollback to savepoint s2");
    expect(await queueAutoEdit(db, { videoType: "workout", sourceIds: [src] })).toMatchObject({ ok: false, error: expect.stringMatching(/used/) });
  }, 60_000);

  it("fails in plain words when the sources were used meanwhile, and when ffmpeg is missing", async () => {
    const q = await queueAutoEdit(db, { videoType: "physique", sourceIds: [sources[0]!], seed: 5 });
    // sources[0] may be 'used' now (previous test); queueAutoEdit refuses those: use a fresh clip instead.
    const fresh = (
      await db.query(
        `insert into media (content_hash, source_path, r2_key, duration_s, status, role, lifecycle, video_type) values ($1, 'p.mov', $2, 8, 'ready', 'raw', 'new', 'physique') returning id`,
        [`dbt-ae-p-${run}`, `library/dbt-ae-0-${run}.mp4`],
      )
    ).rows[0].id as string;
    const q2 = q.ok ? q : await queueAutoEdit(db, { videoType: "physique", sourceIds: [fresh], seed: 5 });
    if (!q2.ok) throw new Error(q2.error);
    await db.query(`update media set lifecycle = 'archived' where id = any($1::uuid[])`, [(await db.query(`select source_ids from auto_edits where id = $1`, [q2.id])).rows[0].source_ids]);
    const r = await runAutoEditOnce(deps(fakeRunner, [q2.id]));
    expect(r).toMatchObject({ kind: "failed" });
    expect((r as { reason: string }).reason).toMatch(/used, archived or removed/);

    await db.query(`update media set lifecycle = 'new' where id = $1`, [fresh]);
    const q3 = await queueAutoEdit(db, { videoType: "physique", sourceIds: [fresh], seed: 6 });
    if (!q3.ok) throw new Error(q3.error);
    const r3 = await runAutoEditOnce({ ...deps(fakeRunner, [q3.id]), hasFfmpeg: async () => false });
    expect(r3).toMatchObject({ kind: "failed", reason: "ffmpeg is not installed in the worker" });
    const alert = await db.query(`select 1 from alerts where kind = 'config' and acknowledged_at is null and message like 'Auto edits are paused%'`);
    expect(alert.rows.length).toBeGreaterThan(0);
  }, 60_000);
});
