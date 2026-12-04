import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  acceptTemplateProposal,
  DEFAULT_TEMPLATE_PARAMS,
  getTemplateLearn,
  getTemplateParams,
  listExamples,
  listReviewItems,
  loadAutoEditPool,
  markAsExample,
  outputDuration,
  queueAutoEdit,
  queueAutoPick,
  requestStyleLearn,
  requestTemplateLearn,
  runChecked,
  segmentMidpoints,
  setTalkingStyle,
  unmarkExample,
  VISION_VERSION,
  type ExampleMeasurement,
  type MediaStorage,
  type QaResult,
} from "@autopilot/media";
import { ffmpegAutoEditRunner, runAutoEditOnce, runAutoEditPlanOnce, runTemplateLearnOnce, type AutoEditRunner } from "../jobs/auto-edit.js";
import { isEligibleClip, loadLibraryClips } from "../jobs/weekly-draft.js";

/**
 * F33 additions through the db and the job (dev DB, migrated through 0023, ONE rolled-back transaction, fake
 * storage): style examples (other creators' videos) are marked, archived and never picked or posted; the talking
 * template keeps a whole yap/trading take; a finished full log becomes a day breakdown in overlay mode; a template
 * learns its parameters from examples; Review lists the newest footage first. Real ffmpeg renders one talking take.
 */
const url = process.env.DATABASE_URL;
const HAS_FFMPEG = ["ffmpeg", "ffprobe"].every((b) => !spawnSync(b, ["-version"], { stdio: "ignore" }).error);

describe.skipIf(!url)("F33 additions (db)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  const run = randomUUID().slice(0, 8);
  const dir = mkdtempSync(join(tmpdir(), "autopilot-f33k-"));
  const objects = new Map<string, string>();
  const storage: MediaStorage = {
    async download(key, to) {
      copyFileSync(objects.get(key) ?? join(dir, "blank"), to);
    },
    async upload(key, from) {
      const keep = join(dir, `up-${randomUUID()}`);
      copyFileSync(from, keep);
      objects.set(key, keep);
    },
  };
  writeFileSync(join(dir, "blank"), "x");
  const measured: ExampleMeasurement = {
    durationS: 14.3,
    cuts: [1.3, 2.6, 4.1, 5.6, 7.1, 8.6, 10.1, 11.6, 12.8],
    shotLengths: [1.3, 1.3, 1.5, 1.5, 1.5, 1.5, 1.5, 1.5, 1.2, 1.5],
    motionMean: 6,
    audio: { kind: "music", speechRatio: 0, silentRatio: 0, pausesPerMin: 0, heuristic: true },
  };
  const fake: AutoEditRunner = {
    motion: async () => {
      throw new Error("motion is cached in these tests");
    },
    beats: async () => ({ v: 1, bpm: 120, beats: [], confidence: 0 }),
    async render(edl, inputs) {
      writeFileSync(inputs.outPath, `render-${run}-${randomUUID()}`);
      const d = outputDuration(edl);
      return { outPath: inputs.outPath, durationS: d, after: { durationS: d, loudnessLufs: -14, videoCodec: "h264", width: 1080, height: 1920, sizeBytes: 10 } };
    },
    qa: async () => ({ version: 2, issues: [], warnings: [], probe: { durationS: 30, width: 1080, height: 1920, hasAudio: true, fps: 30 } }) as unknown as QaResult,
    poster: async (_p, jpg) => writeFileSync(jpg, "jpg"),
    example: async () => measured,
    silences: async () => {
      throw new Error("silences are cached in these tests");
    },
    scenes: async () => {
      throw new Error("scenes are cached in these tests");
    },
  };
  const deps = (ids: string[], runner: AutoEditRunner = fake) => ({ db, storage, runner, hasFfmpeg: async () => true, log: () => {}, onlyIds: ids, fingerprint: async () => null, timeZone: "UTC" });

  const media = async (o: { tag: string; role?: string; lifecycle?: string; type?: string | null; duration?: number; at?: string; name?: string; summary?: Record<string, unknown> }) => {
    const key = `library/dbt-f33k-${run}-${o.tag}.mp4`;
    const id = String(
      (
        await db.query(
          `insert into media (content_hash, source_path, r2_key, duration_s, status, role, lifecycle, video_type, captured_at)
           values ($1, $2, $3, $4, 'ready', $5, $6, $7, $8) returning id`,
          [`dbt-f33k-${run}-${o.tag}`, o.name ?? `${o.tag}.MOV`, key, o.duration ?? 12, o.role ?? "final", o.lifecycle ?? "new", o.type === undefined ? "workout" : o.type, o.at ?? "2033-02-01T10:00:00Z"],
        )
      ).rows[0].id,
    );
    if (o.summary) {
      const s = Object.fromEntries(Object.entries(o.summary).map(([k, v]) => [k, v && typeof v === "object" && "key" in (v as object) ? { ...(v as object), key } : v]));
      await db.query(`insert into media_analysis (media_id, summary, model) values ($1, $2::jsonb, 'test')`, [id, JSON.stringify(s)]);
    }
    return id;
  };
  const audits = async () => Number((await db.query(`select count(*)::int as n from alerts where kind = 'settings-change'`)).rows[0].n);

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    db = await pool.connect();
    await db.query("begin");
    const put = (k: string, v: unknown) => db.query(`insert into settings (key, value) values ($1, $2::jsonb) on conflict (key) do update set value = excluded.value`, [k, JSON.stringify(v)]);
    for (const k of ["template_params.split-breakdown", "talking_style.yap", "talking_style.trading", "gym_split"]) await put(k, k === "gym_split" ? { split: [] } : {});
    await put("auto_edit_min_queue", 20);
    await put("auto_edit_daily", { dayBreakdown: false, gymEdit: false, splitWeekly: false, talking: true, montage: false });
  }, 60_000);
  afterAll(async () => {
    if (db) {
      await db.query("rollback");
      db.release();
    }
    await pool?.end();
    rmSync(dir, { recursive: true, force: true });
  });

  it("markAsExample: archived, pending drafts rejected (with an event), never picked again; posted stays posted; refused mid-post", async () => {
    const a = await media({ tag: "ex-a", lifecycle: "ready" });
    const b = await media({ tag: "ex-b", lifecycle: "posted" });
    const busy = await media({ tag: "ex-busy", lifecycle: "ready" });
    const batch = (await db.query(`insert into batches (week_start, status) values ('2033-02-07', 'draft') returning id`)).rows[0].id;
    const draft = (await db.query(`insert into batch_items (batch_id, media_id, platform, scheduled_for, status) values ($1, $2, 'instagram', now() + interval '2 days', 'draft') returning id`, [batch, a])).rows[0].id;
    await db.query(`insert into batch_items (batch_id, media_id, platform, scheduled_for, status) values ($1, $2, 'tiktok', now() + interval '2 days', 'approved')`, [batch, busy]);
    // A post going out (publishing, or an outcome not known yet) refuses the mark: it may be out already.
    for (const st of ["publishing", "unknown"]) {
      await db.query(`update batch_items set status = $2 where media_id = $1`, [busy, st]);
      expect(await markAsExample(db, [busy], "gym-edit")).toMatchObject({ ok: false, error: expect.stringMatching(/being posted right now/) });
    }
    // A queued post (not claimed yet) is rejected like a draft; the row lock keeps the outbox from claiming it meanwhile.
    await db.query(`update batch_items set status = 'queued' where media_id = $1`, [busy]);
    expect(await markAsExample(db, [busy], "gym-edit")).toMatchObject({ ok: true, rejectedPosts: 1 });
    const n0 = await audits();
    expect(await markAsExample(db, [a, b], "split-breakdown")).toEqual({ ok: true, marked: 2, rejectedPosts: 1, derivedArchived: 0 });
    expect(await audits()).toBe(n0 + 1);
    expect((await db.query(`select status from batch_items where id = $1`, [draft])).rows[0].status).toBe("rejected");
    expect((await db.query(`select detail from batch_item_events where batch_item_id = $1 and kind = 'reject'`, [draft])).rows[0].detail).toEqual({ reason: "style-example" });
    const rows = Object.fromEntries((await db.query(`select id, lifecycle, example_for from media where id = any($1::uuid[])`, [[a, b]])).rows.map((r) => [r.id, [r.lifecycle, r.example_for]]));
    expect(rows).toEqual({ [a]: ["archived", "split-breakdown"], [b]: ["posted", "split-breakdown"] });
    // The guard: no new post of it, ever.
    await db.query("savepoint g");
    await expect(db.query(`update batch_items set status = 'draft' where id = $1`, [draft])).rejects.toMatchObject({ code: "AP001" });
    await db.query("rollback to savepoint g");
    expect((await listExamples(db, "split-breakdown")).map((x) => x.mediaId).sort()).toEqual([a, b].sort());
    expect(await unmarkExample(db, [b])).toEqual({ ok: true, unmarked: 1 });
    expect((await listExamples(db, "split-breakdown")).map((x) => x.mediaId)).toEqual([a]);
  });

  it("renders made from an example before it was marked are archived with their pending posts (contains-style-example)", async () => {
    const src = await media({ tag: "der-src", role: "raw" });
    const studio = await media({ tag: "der-studio", lifecycle: "ready" });
    const auto = await media({ tag: "der-auto", lifecycle: "review" });
    const touch = await media({ tag: "der-touch", lifecycle: "new" });
    const posted = await media({ tag: "der-posted", lifecycle: "posted" });
    const unrelated = await media({ tag: "der-other", lifecycle: "ready" });
    await db.query(`insert into media_edits (kind, source_media_id, params, status, result_media_id) values ('studio', $1, $2::jsonb, 'done', $3)`, [unrelated, JSON.stringify({ clips: [{ mediaId: src }] }), studio]);
    await db.query(`insert into auto_edits (video_type, source_ids, style, seed, status, result_media_id) values ('workout', $1::uuid[], '{}', 1, 'done', $2)`, [[src], auto]);
    await db.query(`update media set derived_from = $1 where id = any($2::uuid[])`, [src, [touch, posted]]);
    const queuedEdit = (await db.query(`insert into auto_edits (video_type, source_ids, style, seed) values ('workout', $1::uuid[], '{}', 1) returning id`, [[src]])).rows[0].id;
    const batch = (await db.query(`insert into batches (week_start, status) values ('2033-02-14', 'draft') returning id`)).rows[0].id;
    const post = (await db.query(`insert into batch_items (batch_id, media_id, platform, scheduled_for, status) values ($1, $2, 'youtube', now() + interval '2 days', 'draft') returning id`, [batch, studio])).rows[0].id;
    const r = await markAsExample(db, [src], "gym-edit");
    expect(r).toEqual({ ok: true, marked: 1, rejectedPosts: 1, derivedArchived: 3 });
    const life = Object.fromEntries((await db.query(`select id, lifecycle from media where id = any($1::uuid[])`, [[studio, auto, touch, posted, unrelated]])).rows.map((x) => [x.id, x.lifecycle]));
    expect(life).toEqual({ [studio]: "archived", [auto]: "archived", [touch]: "archived", [posted]: "posted", [unrelated]: "ready" });
    expect((await db.query(`select status from batch_items where id = $1`, [post])).rows[0].status).toBe("rejected");
    expect((await db.query(`select detail from batch_item_events where batch_item_id = $1 and kind = 'reject'`, [post])).rows[0].detail).toEqual({ reason: "contains-style-example" });
    expect((await db.query(`select status from auto_edits where id = $1`, [queuedEdit])).rows[0].status).toBe("failed");
    // A render of it that is being posted refuses the mark (the post may already be out).
    const src2 = await media({ tag: "der-src2", role: "raw" });
    const out2 = await media({ tag: "der-out2", lifecycle: "ready" });
    await db.query(`update media set derived_from = $1 where id = $2`, [src2, out2]);
    const p2 = (await db.query(`insert into batch_items (batch_id, media_id, platform, scheduled_for, status) values ($1, $2, 'youtube', now() + interval '3 days', 'draft') returning id`, [batch, out2])).rows[0].id;
    await db.query(`update batch_items set status = 'publishing' where id = $1`, [p2]);
    expect(await markAsExample(db, [src2], "gym-edit")).toMatchObject({ ok: false, error: expect.stringMatching(/A video made from one of these clips is being posted/) });
  });

  it("overlay mode is for finished videos only: a long RAW take with cuts is a normal day breakdown (no 180 s)", async () => {
    const FPS = 10;
    const motion = Array.from({ length: 1200 }, (_, i) => (i / FPS < 8 ? 0.5 : 4 + 3 * Math.sin((2 * Math.PI * ((i / FPS) % 30)) / 2 - Math.PI / 2)));
    const cuts = [8, 38, 68, 98];
    const raw = await media({
      tag: "raw-log",
      role: "raw",
      duration: 120,
      name: "leg day.mp4",
      summary: { motion: { v: 1, fps: FPS, motion, luma: motion.map(() => 100), durationS: 120 }, scenes: { v: 1, cuts, key: "x" }, silence: { v: 1, durationS: 120, silences: [], key: "x" } },
    });
    const q = await queueAutoEdit(db, { videoType: "workout", template: "day-breakdown", sourceIds: [raw], seed: 2 });
    if (!q.ok) throw new Error(q.error);
    const r = await runAutoEditOnce(deps([q.id]));
    expect(r).toMatchObject({ kind: "failed", reason: expect.stringMatching(/Couldn't tell which exercises|at least 4 different exercises/) });
  });

  it("template auto-pick reads a bounded pool: the newest N only, and a split only the last 10 days", async () => {
    const clips: string[] = [];
    for (const [k, at] of ["2033-06-01", "2033-06-05", "2033-06-09"].entries()) clips.push(await media({ tag: `bound-${k}`, role: "raw", at: `${at}T10:00:00Z` }));
    const calls: string[] = [];
    const spy = { query: (sql: string, params?: unknown[]) => (calls.push(sql), db.query(sql, params as unknown[])) };
    const p = await (await import("@autopilot/media")).previewAutoPick(spy as never, { template: "gym-edit", onlyIds: clips, timeZone: "UTC", poolLimit: 2 });
    expect(p.poolSize).toBe(2);
    const facts = calls.find((x) => x.includes("summary->'motion'"))!;
    expect(facts).toBeTruthy();
    const split = await (await import("@autopilot/media")).previewAutoPick(db, { template: "split-breakdown", onlyIds: clips, timeZone: "UTC", now: new Date("2033-06-12T00:00:00Z") });
    expect(split.poolSize).toBe(2); // 06-01 is more than 10 days before 06-12
    expect((await loadAutoEditPool(db, { onlyIds: clips, template: "gym-edit", newest: 1 })).map((c) => c.mediaId)).toEqual([clips[2]]);
  });

  it("every picker skips an example: weekly/daily library rows, the auto-edit pool and source re-check, Learn from examples archives", async () => {
    const ex = await media({ tag: "pick-ex", lifecycle: "ready" });
    const ok = await media({ tag: "pick-ok", lifecycle: "ready" });
    await db.query(`update media set example_for = 'workout' where id = $1`, [ex]);
    const lib = await loadLibraryClips(db);
    expect(lib.some((r) => r.id === ex)).toBe(false);
    expect(lib.find((r) => r.id === ok)).toMatchObject({ exampleFor: null });
    expect(isEligibleClip({ ...lib.find((r) => r.id === ok)!, exampleFor: "gym-edit" })).toBe(false);
    // Auto-edit: a raw take marked after it was queued is refused by the job's source re-check.
    const raw = await media({ tag: "pick-raw", role: "raw", summary: { motion: { v: 1, fps: 10, motion: Array(120).fill(3), luma: Array(120).fill(100), durationS: 12 } } });
    const raw2 = await media({ tag: "pick-raw2", role: "raw" });
    expect((await loadAutoEditPool(db, { onlyIds: [raw, raw2] })).length).toBe(2);
    const q = await queueAutoEdit(db, { videoType: "workout", sourceIds: [raw], seed: 1 });
    if (!q.ok) throw new Error(q.error);
    await markAsExample(db, [raw, raw2], "montage");
    expect(await loadAutoEditPool(db, { onlyIds: [raw, raw2] })).toEqual([]);
    // Marking stops a queued edit of it at once...
    expect((await db.query(`select status, error from auto_edits where id = $1`, [q.id])).rows[0]).toMatchObject({ status: "failed", error: expect.stringMatching(/style example/) });
    // ...and an edit queued before a hand edit marked its clip is refused by the job's source re-check.
    const raw3 = await media({ tag: "pick-raw3", role: "raw", summary: { motion: { v: 1, fps: 10, motion: Array(120).fill(3), luma: Array(120).fill(100), durationS: 12 } } });
    const q3 = await queueAutoEdit(db, { videoType: "workout", sourceIds: [raw3], seed: 1 });
    if (!q3.ok) throw new Error(q3.error);
    await db.query(`update media set example_for = 'workout' where id = $1`, [raw3]);
    expect(await runAutoEditOnce(deps([q3.id]))).toMatchObject({ kind: "failed", reason: expect.stringMatching(/used, archived or removed/) });
    expect(await queueAutoEdit(db, { videoType: "workout", sourceIds: [raw2] })).toMatchObject({ ok: false, error: expect.stringMatching(/style example/) });
    // The F27 "Learn from examples" marks (and archives) its examples too.
    const styleEx = await media({ tag: "style-ex", lifecycle: "new" });
    expect(await requestStyleLearn(db, "workout", [styleEx])).toEqual({ ok: true });
    expect((await db.query(`select lifecycle, example_for from media where id = $1`, [styleEx])).rows[0]).toEqual({ lifecycle: "archived", example_for: "workout" });
  });

  it("talking: a yap take kept whole (dead air trimmed, voice polish, quiet ducked bed); newest take first; 1 a day from the top-up", async () => {
    const snd = String((await db.query(`insert into sounds (name, r2_key, duration_s) values ('room tone', $1, 60) returning id`, [`sounds/f33k-${run}.m4a`])).rows[0].id);
    expect(await setTalkingStyle(db, "yap", { bed: { mode: "library", soundId: snd }, bedDb: -30 })).toMatchObject({ ok: true });
    const sil = (durationS: number) => ({ v: 1, durationS, silences: [{ start: 0, end: 1.6 }, { start: durationS - 2, end: durationS }] });
    const older = await media({ tag: "yap-old", type: "yap", duration: 50, at: "2033-02-02T09:00:00Z", summary: { silence: { ...sil(50), key: "x" } } });
    const newer = await media({ tag: "yap-new", type: "yap", duration: 70, at: "2033-02-03T09:00:00Z", summary: { silence: { ...sil(70), key: "x" } } });
    const q = await queueAutoPick(db, { template: "talking", onlyIds: [older, newer], limit: 1, timeZone: "UTC" });
    expect(q.queued.map((x) => [x.template, x.sourceIds])).toEqual([["talking", [newer]]]);
    const r = await runAutoEditOnce(deps([q.queued[0]!.id]));
    expect(r.kind, JSON.stringify(r)).toBe("done");
    if (r.kind !== "done") return;
    expect(r.edl).toMatchObject({ clips: [{ mediaId: newer, inS: 1.3, outS: 68.3 }], audio: "voice", sound: { soundId: snd, volume: 0.032 }, originalVolume: 1, texts: [] });
    expect((await db.query(`select video_type, role, lifecycle from media where id = $1`, [r.mediaId])).rows[0]).toEqual({ video_type: "yap", role: "final", lifecycle: "review" });
    const [item] = await listReviewItems(db, { mediaIds: [r.mediaId] });
    expect(item).toMatchObject({ template: "talking", templateLabel: "Talking (whole take)", musicMode: "library", tiktokAsDraft: false, captionTemplate: null });
    // The daily top-up makes one talking edit (the other take), once a day.
    const t = await runAutoEditPlanOnce(db, { onlyIds: [older, newer], timeZone: "UTC", have: 0 });
    expect(t).toMatchObject({ queued: 1, byTemplate: { talking: 1 } });
    expect(await runAutoEditPlanOnce(db, { onlyIds: [older, newer], timeZone: "UTC", have: 0 })).toMatchObject({ queued: 0 });
    expect(await queueAutoEdit(db, { videoType: "yap", sourceIds: [older] })).toMatchObject({ ok: false, error: expect.stringMatching(/Talking template/) });
  });

  it("a finished full log as a day breakdown: overlay mode keeps the video, labels each segment, runs past 90 s", async () => {
    const FPS = 10;
    const motion = Array.from({ length: 1200 }, (_, i) => {
      const t = i / FPS;
      return t < 8 ? 0.5 : 4 + 3 * Math.sin((2 * Math.PI * (t % 30)) / 2 - Math.PI / 2);
    });
    const cuts = [8, 38, 68, 98];
    const exercises = ["squat", "leg-press", "leg-curl", "calf-raise"];
    const frames = segmentMidpoints(120, cuts).map((t, k) => ({ t, activity: k ? "rep" : "other", ...(k ? { exercise: exercises[k - 1] } : {}) }));
    const log = await media({
      tag: "log",
      duration: 120,
      name: "full log.mp4",
      at: "2033-02-04T18:00:00Z",
      summary: {
        motion: { v: 1, fps: FPS, motion, luma: motion.map(() => 100), durationS: 120 },
        scenes: { v: 1, cuts, key: "x" },
        silence: { v: 1, durationS: 120, silences: [{ start: 0, end: 1 }, { start: 118.5, end: 120 }], key: "x" },
        vision_segments: { v: VISION_VERSION, model: "test", costCents: 0, frames, at: "2033-02-04T19:00:00Z", cuts, key: "x" },
      },
    });
    const pick = await queueAutoPick(db, { template: "day-breakdown", onlyIds: [log], timeZone: "UTC" });
    expect(pick.queued.map((x) => x.sourceIds)).toEqual([[log]]);
    const r = await runAutoEditOnce(deps([pick.queued[0]!.id]));
    expect(r.kind, JSON.stringify(r)).toBe("done");
    if (r.kind !== "done") return;
    expect(r.edl).toMatchObject({ clips: [{ mediaId: log, inS: 0.7, outS: 118.8 }], long: true, sound: null, originalVolume: 1 });
    expect(outputDuration(r.edl)).toBeGreaterThan(90);
    expect(r.edl.texts.map((t) => t.text.split("\n")[0])).toEqual(["Leg Day", "Squat", "Leg Press", "Leg Curl", "Calf Raise"]);
    expect((await db.query(`select template_info from auto_edits where id = $1`, [pick.queued[0]!.id])).rows[0].template_info).toMatchObject({ mode: "overlay", title: "Leg Day" });
  });

  it("learn a template from examples: marked + archived, measured, bounded proposal with a diff; Use these saves it", async () => {
    const e1 = await media({ tag: "tl-1", lifecycle: "ready" });
    const e2 = await media({ tag: "tl-2", lifecycle: "new" });
    expect(await requestTemplateLearn(db, "split-breakdown", [e1, e2])).toEqual({ ok: true });
    expect((await db.query(`select lifecycle, example_for from media where id = any($1::uuid[]) order by source_path`, [[e1, e2]])).rows).toEqual([
      { lifecycle: "archived", example_for: "split-breakdown" },
      { lifecycle: "archived", example_for: "split-breakdown" },
    ]);
    expect((await getTemplateLearn(db, "split-breakdown"))?.status).toBe("queued");
    expect(await runTemplateLearnOnce(deps([]))).toMatchObject({ kind: "done", template: "split-breakdown" });
    const st = (await getTemplateLearn(db, "split-breakdown"))!;
    expect(st.status).toBe("done");
    expect(st.proposed).toMatchObject({ hookShotS: 1.3, lastS: 1.5, capS: 15 });
    expect(st.changes!.map((c) => c.field)).toEqual(expect.arrayContaining(["flashS", "capS"]));
    expect(await getTemplateParams(db, "split-breakdown")).toEqual(DEFAULT_TEMPLATE_PARAMS["split-breakdown"]);
    expect(await acceptTemplateProposal(db, "split-breakdown")).toMatchObject({ ok: true });
    expect(await getTemplateParams(db, "split-breakdown")).toEqual(st.proposed);
    expect(await runTemplateLearnOnce(deps([]))).toEqual({ kind: "idle" });
  });

  it("Review lists the newest footage first (footageAt), whatever order the edits were made in", async () => {
    const mk = async (tag: string, at: string) => {
      const src = await media({ tag: `rv-${tag}`, role: "raw", at, summary: { motion: { v: 1, fps: 10, motion: Array(120).fill(3), luma: Array(120).fill(100), durationS: 12 } } });
      const q = await queueAutoEdit(db, { videoType: "workout", sourceIds: [src], seed: 3, style: { v: 1, type: "workout", lengthS: [5, 8], shotS: [1, 2], beatSync: false, pick: "action", maxClips: 1, speed: 1, originalVolume: 0.15, music: { mode: "none" }, hookText: { on: false, position: "top", durationS: 2, font: "classic" }, fit: "fill" } });
      if (!q.ok) throw new Error(q.error);
      const r = await runAutoEditOnce(deps([q.id]));
      if (r.kind !== "done") throw new Error(JSON.stringify(r));
      return r.mediaId;
    };
    const oldFootage = await mk("old", "2033-01-05T10:00:00Z"); // made first
    const newFootage = await mk("new", "2033-03-05T10:00:00Z");
    const mid = await mk("mid", "2033-02-05T10:00:00Z"); // made last
    const items = (await listReviewItems(db, { mediaIds: [oldFootage, newFootage, mid] })).map((x) => [x.mediaId, x.footageAt]);
    expect(items).toEqual([
      [newFootage, "2033-03-05T10:00:00.000Z"],
      [mid, "2033-02-05T10:00:00.000Z"],
      [oldFootage, "2033-01-05T10:00:00.000Z"],
    ]);
    expect((await listReviewItems(db, { mediaIds: [oldFootage, newFootage, mid], order: "made" }))[0]!.mediaId).toBe(mid);
  });
});

describe.skipIf(!url || !HAS_FFMPEG)("F33 talking take rendered for real (ffmpeg)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  const run = randomUUID().slice(0, 8);
  const dir = mkdtempSync(join(tmpdir(), "autopilot-f33t-"));
  const objects = new Map<string, string>();
  const storage: MediaStorage = {
    async download(key, to) {
      copyFileSync(objects.get(key)!, to);
    },
    async upload(key, from) {
      const keep = join(dir, `up-${objects.size}`);
      copyFileSync(from, keep);
      objects.set(key, keep);
    },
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
    rmSync(dir, { recursive: true, force: true });
  });

  it("2 s of dead air, 8 s of 'talk', 2 s of dead air + an ambient bed → ~8.6 s, 1080×1920, in Review", async () => {
    const take = join(dir, "take.mp4");
    const ff = async (args: string[]) => {
      const r = await runChecked("ffmpeg", ["-v", "error", "-y", ...args], { timeoutMs: 60_000 });
      if (r.code !== 0) throw new Error(r.stderr.slice(-300));
    };
    await ff([
      "-f", "lavfi", "-i", "color=c=0x605040:s=270x480:r=30:d=12",
      "-f", "lavfi", "-i", "sine=f=220:d=12:sample_rate=48000,volume='if(between(t,2,10),if(lt(mod(t,1.2),0.9),1,0),0)':eval=frame",
      "-map", "0:v", "-map", "1:a", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", take,
    ]); // prettier-ignore
    const bed = join(dir, "bed.m4a");
    await ff(["-f", "lavfi", "-i", "anoisesrc=d=30:c=pink:a=0.3", "-c:a", "aac", bed]);
    objects.set(`library/f33t-${run}.mp4`, take);
    objects.set(`sounds/f33t-${run}.m4a`, bed);
    const snd = String((await db.query(`insert into sounds (name, r2_key, duration_s) values ('room', $1, 30) returning id`, [`sounds/f33t-${run}.m4a`])).rows[0].id);
    const id = String(
      (
        await db.query(
          `insert into media (content_hash, source_path, r2_key, duration_s, status, role, lifecycle, video_type, captured_at) values ($1, 'take.MOV', $2, 12, 'ready', 'raw', 'new', 'yap', '2033-04-01T10:00:00Z') returning id`,
          [`f33t-${run}`, `library/f33t-${run}.mp4`],
        )
      ).rows[0].id,
    );
    const q = await queueAutoEdit(db, { videoType: "yap", template: "talking", sourceIds: [id], talkingStyle: { v: 1, bed: { mode: "library", soundId: snd }, bedDb: -30, trim: true, hookText: false } });
    if (!q.ok) throw new Error(q.error);
    const r = await runAutoEditOnce({ db, storage, runner: ffmpegAutoEditRunner, log: () => {}, onlyIds: [q.id], fingerprint: async () => null, timeZone: "UTC" });
    expect(r.kind, JSON.stringify(r)).toBe("done");
    if (r.kind !== "done") return;
    const c = r.edl.clips[0]!;
    expect(c.inS).toBeGreaterThan(1.4);
    expect(c.inS).toBeLessThan(2);
    expect(c.outS).toBeGreaterThan(9.5);
    expect(c.outS).toBeLessThan(10.6);
    expect(r.edl).toMatchObject({ audio: "voice", sound: { soundId: snd } });
    const m = (await db.query(`select duration_s, width, height, lifecycle from media where id = $1`, [r.mediaId])).rows[0];
    expect(Math.abs(Number(m.duration_s) - outputDuration(r.edl))).toBeLessThanOrEqual(0.5);
    expect([Number(m.width), Number(m.height), m.lifecycle]).toEqual([1080, 1920, "review"]);
    const sil = (await db.query(`select summary->'silence' as s from media_analysis where media_id = $1 and summary ? 'silence'`, [id])).rows[0].s;
    expect(sil.silences[0].start).toBeLessThanOrEqual(0.05);
  }, 180_000);
});
