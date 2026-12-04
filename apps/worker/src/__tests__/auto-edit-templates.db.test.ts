import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  autoEditStatus,
  DEFAULT_TEMPLATE_OPTIONS,
  getAutoEditDaily,
  getGymSplit,
  getTemplateOptions,
  listReviewItems,
  loadAutoEditPool,
  outputDuration,
  parseEdl,
  previewAutoPick,
  queueAutoEdit,
  queueAutoPick,
  redoAutoEdit,
  runChecked,
  setAutoEditDaily,
  setGymSplit,
  setTemplateOptions,
  VISION_VERSION,
  type MediaStorage,
  type QaResult,
} from "@autopilot/media";
import { placeSafe } from "@autopilot/research";
import { session, setClip, type FixtureClip } from "../../../../packages/media/src/__tests__/template-fixtures.js";
import { ffmpegAutoEditRunner, formatAutoEditPlanLine, runAutoEditOnce, runAutoEditPlanOnce, type AutoEditRunner } from "../jobs/auto-edit.js";

/**
 * F33 templates through the auto-edit job against the dev DB (migrated through 0023), inside ONE rolled-back
 * transaction, with fake storage. The clips' understanding (motion profiles + version-2 vision labels with exercise
 * ids and poses) is cached in media_analysis, as the worker would have left it; a fake runner renders (a copy). When
 * ffmpeg is installed a gym edit is also rendered for real (a generated clip whose box does "reps" + a sound with a
 * drop). Every result lands in Review only: nothing is scheduled.
 */
const url = process.env.DATABASE_URL;
const HAS_FFMPEG = ["ffmpeg", "ffprobe"].every((b) => !spawnSync(b, ["-version"], { stdio: "ignore" }).error);

describe.skipIf(!url)("F33 templates through the auto-edit job (db, fake storage)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  const run = randomUUID().slice(0, 8);
  const dir = mkdtempSync(join(tmpdir(), "autopilot-f33-db-"));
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
  const dropCalls: string[] = [];
  const fakeRunner: AutoEditRunner = {
    motion: async () => {
      throw new Error("every test clip's motion is cached");
    },
    beats: async () => ({ v: 1, bpm: 120, beats: [], confidence: 0 }),
    async render(edl, inputs) {
      copyFileSync(inputs.clipPaths[0]!, inputs.outPath);
      writeFileSync(inputs.outPath, `render-${run}-${randomUUID()}`, { flag: "a" });
      const d = outputDuration(edl);
      return { outPath: inputs.outPath, durationS: d, after: { durationS: d, loudnessLufs: -14, videoCodec: "h264", width: 1080, height: 1920, sizeBytes: 10 } };
    },
    qa: async () => ({ version: 2, issues: [], warnings: [], probe: { durationS: 10, width: 1080, height: 1920, hasAudio: true, fps: 30 } }) as unknown as QaResult,
    poster: async (_p, jpg) => writeFileSync(jpg, "jpg"),
    example: async () => {
      throw new Error("not used");
    },
    drop: async (p) => {
      dropCalls.push(p);
      return { v: 1, t: 9, stepDb: 8 };
    },
  };
  const deps = (ids: string[], runner: AutoEditRunner = fakeRunner) => ({ db, storage, runner, hasFfmpeg: async () => true, log: () => {}, onlyIds: ids, fingerprint: async () => null, timeZone: "UTC" });
  let soundId = "";
  const NOW = new Date("2032-05-12T12:00:00Z");

  /** A clip row + its cached understanding (motion profile, version-2 vision labels for this file). */
  const insert = async (fx: FixtureClip, o: { lifecycle?: string; name?: string } = {}): Promise<string> => {
    const key = `library/dbt-f33-${run}-${randomUUID().slice(0, 8)}.mp4`;
    const file = join(dir, `${randomUUID()}.mp4`);
    writeFileSync(file, `clip-${key}`);
    objects.set(key, file);
    const c = fx.clip;
    const id = String(
      (
        await db.query(
          `insert into media (content_hash, source_path, r2_key, duration_s, status, role, lifecycle, video_type, captured_at)
           values ($1, $2, $3, $4, 'ready', 'raw', $5, $6, $7) returning id`,
          [`dbt-f33-${key}`, o.name ?? c.name, key, c.durationS, o.lifecycle ?? "new", c.videoType ?? "workout", c.createdAt],
        )
      ).rows[0].id,
    );
    const motion = { v: 1, fps: 10, motion: c.motion, luma: c.luma, durationS: c.durationS };
    const vision = { v: VISION_VERSION, key, model: "test", costCents: 0, frames: c.vision ?? [], at: NOW.toISOString() };
    await db.query(`insert into media_analysis (media_id, summary, model) values ($1, jsonb_build_object('motion', $2::jsonb, 'vision', $3::jsonb), 'test')`, [id, JSON.stringify(motion), JSON.stringify(vision)]);
    return id;
  };
  const insertAll = async (xs: FixtureClip[]) => {
    const ids: string[] = [];
    for (const x of xs) ids.push(await insert(x));
    return ids;
  };

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    db = await pool.connect();
    await db.query("begin");
    // This file starts from the defaults (the dev DB may hold saved settings); all rolled back at the end.
    const put = (k: string, v: unknown) =>
      db.query(`insert into settings (key, value, updated_at) values ($1, $2::jsonb, now()) on conflict (key) do update set value = excluded.value, updated_at = now()`, [k, JSON.stringify(v)]);
    await put("gym_split", { split: [] });
    await put("editor_rules.workout", {});
    await put("auto_edit_min_queue", 20);
    await put("auto_edit_daily", { dayBreakdown: true, gymEdit: true, splitWeekly: true, talking: false, montage: false });
    for (const t of ["gym-edit", "day-breakdown", "split-breakdown"] as const) await put(`template.${t}`, DEFAULT_TEMPLATE_OPTIONS[t]);
    const snd = join(dir, "sound.m4a");
    writeFileSync(snd, "sound");
    objects.set(`sounds/dbt-f33-${run}.m4a`, snd);
    soundId = String((await db.query(`insert into sounds (name, r2_key, duration_s) values ('f33 bed', $1, 30) returning id`, [`sounds/dbt-f33-${run}.m4a`])).rows[0].id);
    // Only this sound in Sounds for these edits ("any sound" picks among the library: pin it).
    for (const t of ["gym-edit", "day-breakdown", "split-breakdown"] as const) await put(`template.${t}`, { ...DEFAULT_TEMPLATE_OPTIONS[t], music: { mode: "library", soundId, volume: 0.8 } });
  }, 60_000);

  afterAll(async () => {
    if (db) {
      await db.query("rollback");
      db.release();
    }
    await pool?.end();
    rmSync(dir, { recursive: true, force: true });
  });

  it("gym edit: one clip, 5 clean reps, the drop at 35 % (measured once, cached), moody; Review card says Gym edit", async () => {
    const squat = await insert(setClip(1, "squat", "2032-05-01T15:00:00Z", 14));
    const press = await insert(setClip(2, "leg-press", "2032-05-01T15:01:00Z", 6));
    const q = await queueAutoEdit(db, { videoType: "workout", template: "gym-edit", sourceIds: [squat, press], seed: 1 });
    if (!q.ok) throw new Error(q.error);
    const row = (await db.query(`select template, template_options from auto_edits where id = $1`, [q.id])).rows[0];
    expect(row.template).toBe("gym-edit");
    expect(row.template_options).toMatchObject({ grade: true, tiktokDraft: true, music: { soundId } });
    const r = await runAutoEditOnce(deps([q.id]));
    expect(r.kind, JSON.stringify(r)).toBe("done");
    if (r.kind !== "done") return;
    expect(r.edl).toMatchObject({ clips: [{ mediaId: squat, inS: 5, outS: 15, speed: 1 }], texts: [], grade: "moody", sound: { soundId, offsetS: 5.5 }, originalVolume: 0.1 });
    const m = (await db.query(`select * from media where id = $1`, [r.mediaId])).rows[0];
    expect(m).toMatchObject({ role: "final", lifecycle: "review", video_type: "workout", folder: "Auto edits", derived_from: squat });
    expect(m.source_path).toBe(`workout-gym-edit-${q.id.slice(0, 8)}.mp4`);
    const e = (await db.query(`select params from media_edits where result_media_id = $1 and kind = 'auto'`, [r.mediaId])).rows[0];
    expect(parseEdl(e.params)).toMatchObject({ ok: true, edl: { grade: "moody" } });
    const a = (await db.query(`select source_ids, template_info from auto_edits where id = $1`, [q.id])).rows[0];
    expect(a.source_ids).toEqual([squat]); // the leg press clip went back to the pool
    expect(a.template_info).toEqual({ template: "gym-edit", title: null, exercise: "Squat", reps: 5, durationS: 10 });
    // The drop is cached on the sound: a second gym edit doesn't measure again.
    expect((await db.query(`select beat_drop from sounds where id = $1`, [soundId])).rows[0].beat_drop).toEqual({ v: 1, t: 9, stepDb: 8 });
    const q2 = await queueAutoEdit(db, { videoType: "workout", template: "gym-edit", sourceIds: [press, await insert(setClip(3, "hack-squat", "2032-05-01T15:02:00Z", 12))], seed: 2 });
    if (!q2.ok) throw new Error(q2.error);
    expect((await runAutoEditOnce(deps([q2.id]))).kind).toBe("done");
    expect(dropCalls).toHaveLength(1);
    // Review: the template's name, TikTok to the inbox (a trending sound added there), the gym-edit caption pattern.
    const [item] = await listReviewItems(db, { mediaIds: [r.mediaId] });
    expect(item).toMatchObject({ template: "gym-edit", templateLabel: "Gym edit", tiktokAsDraft: true, musicMode: "library", captionTemplate: { kind: "gym-edit" }, templateInfo: { exercise: "Squat" } });
    expect((await autoEditStatus(db, [q.id]))[0]).toMatchObject({ template: "gym-edit", status: "done" });
    // Nothing scheduled.
    expect((await db.query(`select count(*)::int as n from batch_items where media_id = $1`, [r.mediaId])).rows[0].n).toBe(0);
  }, 60_000);

  let dayIds: string[] = [];
  let dayResult = "";
  it("day breakdown: auto-pick previews the session with its labels; the job titles it, S counts the day's real sets", async () => {
    const push = session(10, "2032-05-11T15:00:00Z", ["bench-press", "incline-dumbbell-press", "overhead-press", "lateral-raise", "triceps-pushdown"], 2, { pose: true });
    dayIds = await insertAll(push);
    // A third bench set from that session, already posted in another edit: not footage any more, but a real set.
    const usedBench = await insert(setClip(30, "bench-press", "2032-05-11T15:40:00Z", 12), { lifecycle: "used" });
    const preview = await previewAutoPick(db, { template: "day-breakdown", onlyIds: [...dayIds, usedBench], timeZone: "UTC" });
    expect(preview.reason).toBeNull();
    expect(preview.edits).toHaveLength(1);
    expect(preview.edits[0]).toMatchObject({ template: "day-breakdown", title: "Push Day", day: "2032-05-11", videoType: "workout" });
    const ex = preview.edits[0]!.exercises!;
    expect(ex.map((x) => [x.name, x.sets])).toEqual([
      ["Bench Press", 2],
      ["Incline Dumbbell Press", 2],
      ["Overhead Press", 2],
      ["Lateral Raise", 2],
      ["Triceps Pushdown", 2],
    ]);
    // R: the median rep count of the cached motion (11–12 s sets at a 2 s rhythm: 6 or 7).
    for (const x of ex) {
      expect(x.reps).toBeGreaterThanOrEqual(6);
      expect(x.reps).toBeLessThanOrEqual(7);
      expect(x.label).toBe(`${x.name}\n2 × ${x.reps}`);
    }
    expect(preview.edits[0]!.clips.map((c) => c.mediaId)).toEqual(dayIds); // the pose rides along; the used clip isn't footage
    const q = await queueAutoPick(db, { template: "day-breakdown", onlyIds: [...dayIds, usedBench], timeZone: "UTC" });
    expect(q.queued).toHaveLength(1);
    expect(q.queued[0]!.template).toBe("day-breakdown");
    const r = await runAutoEditOnce(deps([q.queued[0]!.id]));
    expect(r.kind, JSON.stringify(r)).toBe("done");
    if (r.kind !== "done") return;
    dayResult = r.mediaId;
    // The same labels, except that the bench press counts the day's third (already posted) set.
    expect(r.edl.texts.map((t) => t.text)).toEqual(["Push Day", ...ex.map((x) => (x.name === "Bench Press" ? `${x.name}\n3 × ${x.reps}` : x.label))]);
    expect(outputDuration(r.edl)).toBeGreaterThanOrEqual(35);
    expect(outputDuration(r.edl)).toBeLessThanOrEqual(60);
    const a = (await db.query(`select template_info from auto_edits where id = $1`, [q.queued[0]!.id])).rows[0];
    expect(a.template_info).toMatchObject({ template: "day-breakdown", title: "Push Day", dayName: "Push" });
    const [item] = await listReviewItems(db, { mediaIds: [r.mediaId] });
    expect(item).toMatchObject({ template: "day-breakdown", templateLabel: "Day breakdown", hook: "Push Day", captionTemplate: { kind: "day-breakdown", dayName: "Push" } });
    // The day's clips are held for day breakdowns only: a gym edit may still use them.
    expect(await loadAutoEditPool(db, { onlyIds: dayIds, template: "day-breakdown" })).toHaveLength(dayIds.length - new Set(r.edl.clips.map((c) => c.mediaId)).size);
    expect(await loadAutoEditPool(db, { onlyIds: dayIds, template: "gym-edit" })).toHaveLength(dayIds.length);
  }, 60_000);

  it("Redo keeps the template (with the template's current options)", async () => {
    await setTemplateOptions(db, "day-breakdown", { ...(await getTemplateOptions(db, "day-breakdown")), subtitle: true });
    const q = await redoAutoEdit(db, dayResult);
    if (!q.ok) throw new Error(q.error);
    const row = (await db.query(`select template, template_options, origin from auto_edits where id = $1`, [q.id])).rows[0];
    expect(row).toMatchObject({ template: "day-breakdown", origin: "redo", template_options: { subtitle: true } });
    const r = await runAutoEditOnce(deps([q.id]));
    expect(r.kind).toBe("done");
    if (r.kind !== "done") return;
    expect(r.edl.texts.slice(0, 2).map((t) => t.text)).toEqual(["Push Day", "Full Workout"]);
    expect((await db.query(`select lifecycle from media where id = $1`, [dayResult])).rows[0].lifecycle).toBe("archived");
    dayResult = r.mediaId;
  }, 60_000);

  it("split breakdown: the last 10 days' sessions (a recap may re-use posted clips), Day N + pill + tally", async () => {
    const a = await insertAll(session(100, "2032-05-05T15:00:00Z", ["squat", "romanian-deadlift", "calf-raise"], 2));
    const b = await insertAll(session(200, "2032-05-07T15:00:00Z", ["lat-pulldown", "barbell-row", "dumbbell-curl"], 2));
    const c = await insertAll(session(300, "2032-05-09T15:00:00Z", ["incline-dumbbell-press", "lateral-raise"], 2));
    const old = await insertAll(session(400, "2032-04-20T15:00:00Z", ["leg-press", "leg-curl"], 2)); // too old
    const usedLeg = await insert(setClip(150, "squat", "2032-05-05T15:30:00Z", 12), { lifecycle: "used" });
    // A posted clip may be part of a split breakdown (a recap), never of a day breakdown.
    expect(await queueAutoEdit(db, { videoType: "workout", template: "day-breakdown", sourceIds: [usedLeg] })).toMatchObject({ ok: false, error: expect.stringMatching(/used/) });
    const only = [...a, ...b, ...c, ...old, usedLeg, ...dayIds];
    const preview = await previewAutoPick(db, { template: "split-breakdown", onlyIds: only, timeZone: "UTC", now: NOW });
    expect(preview.edits).toHaveLength(1);
    expect(preview.edits[0]!.title).toBe("My 4-Day Workout Split");
    expect(preview.edits[0]!.days!.map((d) => [d.day, d.name, d.muscles])).toEqual([
      ["2032-05-05", "Leg", ["Quads", "Hamstrings", "Calves"]],
      ["2032-05-07", "Back & Biceps", ["Back", "Biceps"]],
      ["2032-05-09", "Push", ["Chest", "Shoulders"]],
      ["2032-05-11", "Push", ["Chest", "Shoulders", "Triceps"]],
    ]);
    expect(preview.edits[0]!.clips.map((x) => x.mediaId)).toContain(usedLeg);
    expect(preview.edits[0]!.clips.map((x) => x.mediaId).some((id) => old.includes(id))).toBe(false);
    const q = await queueAutoPick(db, { template: "split-breakdown", onlyIds: only, timeZone: "UTC", now: NOW });
    expect(q.queued).toHaveLength(1);
    const r = await runAutoEditOnce(deps([q.queued[0]!.id]));
    expect(r.kind, JSON.stringify(r)).toBe("done");
    if (r.kind !== "done") return;
    expect(r.edl.texts[0]!.text).toBe("My 4-Day Workout Split");
    expect(r.edl.texts.filter((t) => /^Day \d$/.test(t.text)).map((t) => t.text)).toEqual(["Day 1", "Day 2", "Day 3", "Day 4"]);
    expect(r.edl.texts.filter((t) => t.bg === "box").every((t) => t.bgColor === "#FFFFFF" && t.color === "#000000")).toBe(true);
    // Day 1's leg tally counts the real sets of that day: 3 squats (one of them posted already), 2 RDLs, 2 calf raises.
    const info = (await db.query(`select template_info from auto_edits where id = $1`, [q.queued[0]!.id])).rows[0].template_info;
    expect(info.days[0].tally).toEqual(expect.arrayContaining(["3 – QUADS"]));
    expect(info.days).toHaveLength(4);
    const [item] = await listReviewItems(db, { mediaIds: [r.mediaId] });
    expect(item).toMatchObject({ template: "split-breakdown", captionTemplate: { kind: "split-breakdown", days: 4 } });
  }, 60_000);

  it("fails in plain words (and lands nothing in Review) when a day has fewer than 4 exercises", async () => {
    const ids = await insertAll(session(500, "2032-05-10T09:00:00Z", ["squat", "leg-press", "leg-curl"], 2));
    const q = await queueAutoEdit(db, { videoType: "workout", template: "day-breakdown", sourceIds: ids, seed: 3 });
    if (!q.ok) throw new Error(q.error);
    const r = await runAutoEditOnce(deps([q.id]));
    expect(r).toMatchObject({ kind: "failed", reason: expect.stringMatching(/^A day breakdown needs at least 4 different exercises/) });
    expect((await db.query(`select status, result_media_id, error from auto_edits where id = $1`, [q.id])).rows[0]).toMatchObject({ status: "failed", result_media_id: null, error: expect.stringMatching(/This session has 3/) });
    expect(await queueAutoEdit(db, { videoType: "physique", template: "gym-edit", sourceIds: ids })).toEqual({ ok: false, error: "Gym edit edits are made from Workout clips." });
  }, 60_000);

  it("daily top-up: 1 day breakdown + 1 gym edit (another set than the day's), a split once a week; once a day", async () => {
    // Review + Ready start empty here (the dev DB's own videos are archived inside this rolled-back transaction).
    await db.query(`update media set lifecycle = 'archived' where role = 'final' and lifecycle in ('review','ready')`);
    await db.query(`update auto_edits set status = 'failed' where status in ('queued','running')`);
    // Two sets per exercise: a long one (the day breakdown's best set) and a short 4-rep one (gym-edit material).
    const t0 = Date.parse("2032-05-12T08:00:00Z");
    const at = (k: number) => new Date(t0 + k * 60_000).toISOString();
    const exercises = ["squat", "leg-press", "romanian-deadlift", "leg-curl", "calf-raise", "hip-thrust"];
    const fresh = exercises.flatMap((ex, k) => [setClip(600 + 2 * k, ex, at(2 * k), 14, { periodS: 1.5 }), setClip(601 + 2 * k, ex, at(2 * k + 1), 6.5, { periodS: 1.5 })]);
    const ids = await insertAll(fresh);
    const firstSets = ids.filter((_, i) => i % 2 === 0);
    const r = await runAutoEditPlanOnce(db, { onlyIds: ids, timeZone: "UTC", now: NOW });
    expect(r.queued).toBe(2);
    expect(r.byTemplate).toEqual({ "day-breakdown": 1, "gym-edit": 1 }); // no split: one was made this week
    expect(formatAutoEditPlanLine(r)).toMatch(/queued 2 \(day 1, gym 1\)/);
    const rows = (await db.query(`select id, template, source_ids, origin from auto_edits where origin = 'top-up' and source_ids && $1::uuid[] order by requested_at`, [ids])).rows;
    const day = rows.find((x) => x.template === "day-breakdown")!;
    const gym = rows.find((x) => x.template === "gym-edit")!;
    expect(day.source_ids.length).toBe(ids.length);
    expect(gym.source_ids.some((id: string) => firstSets.includes(id))).toBe(false);
    // Made in queue order, the two never show the same clip.
    const a = await runAutoEditOnce(deps([day.id]));
    const b = await runAutoEditOnce(deps([gym.id]));
    if (a.kind !== "done" || b.kind !== "done") throw new Error(JSON.stringify([a, b]));
    expect(a.edl.clips.some((c) => b.edl.clips.some((x) => x.mediaId === c.mediaId))).toBe(false);
    // Once a day.
    expect(await runAutoEditPlanOnce(db, { onlyIds: ids, timeZone: "UTC", now: NOW })).toMatchObject({ queued: 0, skipped: "no-clips" });
    // Off is off.
    await db.query(`update settings set value = '0'::jsonb where key = 'auto_edit_min_queue'`);
    expect(await runAutoEditPlanOnce(db, { onlyIds: ids, timeZone: "UTC", now: NOW })).toMatchObject({ queued: 0, skipped: "off" });
    await db.query(`update settings set value = '20'::jsonb where key = 'auto_edit_min_queue'`);
  }, 60_000);

  it("settings helpers: the split (place-checked), template options and the daily defaults, each with the audit row", async () => {
    const audits = async () => Number((await db.query(`select count(*)::int as n from alerts where kind = 'settings-change'`)).rows[0].n);
    const before = await audits();
    expect(await setGymSplit(db, { split: [{ name: "Push", muscles: ["Chest", "Shoulders", "Triceps"] }, { name: "Pull", muscles: ["Back", "Biceps"] }] }, { placeSafe: (t) => placeSafe(t) })).toMatchObject({ ok: true });
    expect((await getGymSplit(db)).split.map((d) => d.name)).toEqual(["Push", "Pull"]);
    expect(await setGymSplit(db, { split: [{ name: "Push at Main St", muscles: ["Chest"] }] }, { placeSafe: (t) => placeSafe(t) })).toMatchObject({ ok: false });
    expect(await setTemplateOptions(db, "gym-edit", { music: { mode: "library", soundId: randomUUID(), volume: 1 } })).toEqual({ ok: false, error: "That sound isn't in Sounds any more. Pick another one." });
    expect(await setTemplateOptions(db, "gym-edit", { lowerThird: true })).toMatchObject({ ok: true, options: { lowerThird: true, grade: true } });
    expect(await setAutoEditDaily(db, { splitWeekly: false })).toMatchObject({ ok: true, daily: { splitWeekly: false, dayBreakdown: true } });
    expect(await getAutoEditDaily(db)).toMatchObject({ splitWeekly: false });
    expect((await audits()) - before).toBe(3);
  });
});

describe.skipIf(!url || !HAS_FFMPEG)("F33 gym edit rendered for real (ffmpeg)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  const run = randomUUID().slice(0, 8);
  const dir = mkdtempSync(join(tmpdir(), "autopilot-f33-real-"));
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
  const ff = async (args: string[]) => {
    const r = await runChecked("ffmpeg", ["-v", "error", "-y", ...args], { timeoutMs: 60_000 });
    if (r.code !== 0) throw new Error(r.stderr.slice(-300));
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

  it("a box doing 'reps' for 12 s + a sound with a drop → a 10 s moody take, the drop at 35 %, 1080×1920, poster", async () => {
    const clip = join(dir, "set.mp4");
    // Still 2 s, then the box moves up and down (one rep every 2 s of motion) for 12 s, then still.
    await ff([
      "-f", "lavfi", "-i", "color=c=0x405060:s=270x480:r=30:d=16",
      "-f", "lavfi", "-i", "color=c=0xe0e0e0:s=80x130:r=30:d=16",
      "-f", "lavfi", "-i", "sine=f=220:d=16:sample_rate=48000",
      "-filter_complex", "[0:v][1:v]overlay=x=95:y='if(between(t,2,14),175+140*sin(2*PI*(t-2)/4),175)'[v]",
      "-map", "[v]", "-map", "2:a", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", clip,
    ]); // prettier-ignore
    const snd = join(dir, "drop.m4a");
    await ff(["-f", "lavfi", "-i", "aevalsrc='if(lt(t,7),0.03*sin(2*PI*440*t),0.6*sin(2*PI*55*t))':s=44100:d=30", "-c:a", "aac", snd]);
    objects.set(`library/dbt-f33r-${run}.mp4`, clip);
    objects.set(`sounds/dbt-f33r-${run}.m4a`, snd);
    const soundId = String((await db.query(`insert into sounds (name, r2_key, duration_s) values ('drop', $1, 30) returning id`, [`sounds/dbt-f33r-${run}.m4a`])).rows[0].id);
    const id = String(
      (
        await db.query(
          `insert into media (content_hash, source_path, r2_key, duration_s, status, role, lifecycle, video_type, captured_at)
           values ($1, 'Squat.MOV', $2, 16, 'ready', 'raw', 'new', 'workout', '2032-06-01T15:00:00Z') returning id`,
          [`dbt-f33r-${run}`, `library/dbt-f33r-${run}.mp4`],
        )
      ).rows[0].id,
    );
    const q = await queueAutoEdit(db, {
      videoType: "workout",
      template: "gym-edit",
      sourceIds: [id],
      seed: 1,
      templateOptions: { ...DEFAULT_TEMPLATE_OPTIONS["gym-edit"], lowerThird: true, music: { mode: "library", soundId, volume: 0.8 } },
    });
    if (!q.ok) throw new Error(q.error);
    const r = await runAutoEditOnce({ db, storage, runner: ffmpegAutoEditRunner, log: () => {}, onlyIds: [q.id], fingerprint: async () => null, timeZone: "UTC" });
    expect(r.kind, JSON.stringify(r)).toBe("done");
    if (r.kind !== "done") return;
    expect(r.edl).toMatchObject({ clips: [{ mediaId: id, inS: 3, outS: 13 }], grade: "moody", texts: [{ text: "SQUAT" }] });
    const drop = (await db.query(`select beat_drop from sounds where id = $1`, [soundId])).rows[0].beat_drop;
    expect(Math.abs(drop.t - 7)).toBeLessThanOrEqual(0.15);
    expect(r.edl.sound!.offsetS).toBeCloseTo(drop.t - 3.5, 2);
    const m = (await db.query(`select duration_s, width, height, poster_key, lifecycle from media where id = $1`, [r.mediaId])).rows[0];
    expect(Math.abs(Number(m.duration_s) - 10)).toBeLessThanOrEqual(0.5);
    expect([Number(m.width), Number(m.height)]).toEqual([1080, 1920]);
    expect(m.poster_key).toMatch(/^posters\//);
    expect(m.lifecycle).toBe("review");
  }, 180_000);
});
