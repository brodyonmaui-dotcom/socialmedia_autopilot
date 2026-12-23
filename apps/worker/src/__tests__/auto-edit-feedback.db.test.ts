import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEFAULT_EDITOR_RULES,
  DEFAULT_STYLES,
  editorRulesKey,
  feedbackContext,
  FixError,
  getEditorRules,
  getStyle,
  listReviewItems,
  queueAutoEdit,
  redoWithFeedback,
  removeLearnedRule,
  resetEditorRules,
  rulesSentences,
  setEditorRules,
  styleKey,
  type EditStyle,
  type MediaStorage,
  type QaResult,
  setAutoEditMinQueue,
  VISION_VERSION,
} from "@autopilot/media";
import { interpretFeedback } from "@autopilot/research";
import { cachedVision, drainAutoEdits, ensureVisionLabels, labelPoolVisionOnce, runAutoEditOnce, type AutoEditRunner } from "../jobs/auto-edit.js";

/**
 * F31 Redo with feedback against the dev DB (migrated through 0022) inside ONE rolled-back transaction, with fake
 * storage and a fake ffmpeg runner: the feedback is stored with the request, the redo is queued with the rules,
 * "Remember" updates the type's settings (with the audit row) and later edits get the rules; the planner then
 * refuses walking (a plain reason) and uses the reps; the vision labels are cached per file (no second AI call).
 */
const url = process.env.DATABASE_URL;

describe.skipIf(!url)("auto-edit Redo with feedback (db, fake storage and runner)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  const run = randomUUID().slice(0, 8);
  const dir = mkdtempSync(join(tmpdir(), "autopilot-f31-db-"));
  const src = join(dir, "src.mp4");
  writeFileSync(src, "clip");
  const storage: MediaStorage = { download: async (_k, to) => copyFileSync(src, to), upload: async () => {} };
  /** 12 s clips: a burst of motion with no rhythm (walking into frame), the rest still. */
  const runner: AutoEditRunner = {
    motion: async () => ({ v: 1, fps: 10, motion: Array.from({ length: 120 }, (_, i) => (i > 20 && i < 100 ? 8 + (i % 7) * 0.3 : 1)), luma: Array(120).fill(100), durationS: 12 }),
    beats: async () => ({ v: 1, bpm: 120, beats: [], confidence: 0 }),
    async render(_edl, inputs) {
      writeFileSync(inputs.outPath, `render-${run}-${randomUUID()}`);
      return { outPath: inputs.outPath, durationS: 6, after: { durationS: 6, loudnessLufs: -14, videoCodec: "h264", width: 1080, height: 1920, sizeBytes: 10 } };
    },
    qa: async () => ({ version: 2, issues: [], warnings: [], probe: { durationS: 6, width: 1080, height: 1920, hasAudio: true, fps: 30 } }) as unknown as QaResult,
    poster: async (_p, jpg) => writeFileSync(jpg, "jpg"),
    example: async () => {
      throw new Error("not used");
    },
    frames: async (_p, d) => [1, 2, 3, 4, 5, 6].map((k) => ({ t: (d * (k - 0.5)) / 6, jpeg: Buffer.from([0xff, 0xd8, k, 0xff, 0xd9]) })),
  };
  const deps = (ids: string[], extra: Record<string, unknown> = {}) => ({ db, storage, runner, hasFfmpeg: async () => true, log: () => {}, onlyIds: ids, fingerprint: async () => null, ...extra });
  const style: EditStyle = { ...DEFAULT_STYLES.workout, lengthS: [5, 8], shotS: [1, 1.5], maxClips: 3, music: { mode: "none" } };
  const sources: string[] = [];
  let resultId = "";
  let firstJob = "";
  const clip = async (tag: string) =>
    String(
      (
        await db.query(
          `insert into media (content_hash, source_path, r2_key, duration_s, status, role, lifecycle, video_type, captured_at)
           values ($1, $2, $3, 12, 'ready', 'raw', 'new', 'workout', '2031-03-03T10:00:00Z') returning id`,
          [`dbt-f31-${tag}-${run}`, `${tag}.MOV`, `library/dbt-f31-${tag}-${run}.mp4`],
        )
      ).rows[0].id,
    );

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    db = await pool.connect();
    await db.query("begin");
    // The dev DB may hold saved styles/rules: this file starts from the defaults (rolled back at the end).
    for (const [k, v] of [[styleKey("workout"), DEFAULT_STYLES.workout], [editorRulesKey("workout"), DEFAULT_EDITOR_RULES]] as const)
      await db.query(`insert into settings (key, value) values ($1, $2::jsonb) on conflict (key) do update set value = excluded.value`, [k, JSON.stringify(v)]);
    for (const k of [0, 1, 2]) sources.push(await clip(`s${k}`));
    const q = await queueAutoEdit(db, { videoType: "workout", sourceIds: sources, style, seed: 31 });
    if (!q.ok) throw new Error(q.error);
    firstJob = q.id;
    const r = await runAutoEditOnce(deps([q.id]));
    if (r.kind !== "done") throw new Error(JSON.stringify(r));
    resultId = r.mediaId;
  }, 60_000);

  afterAll(async () => {
    if (db) {
      await db.query("rollback");
      db.release();
    }
    await pool?.end();
    rmSync(dir, { recursive: true, force: true });
  });

  it("every request snapshots the type's rules (none yet)", async () => {
    const row = (await db.query(`select rules, feedback, feedback_parsed from auto_edits where id = $1`, [firstJob])).rows[0];
    expect(row).toEqual({ rules: DEFAULT_EDITOR_RULES, feedback: null, feedback_parsed: null });
  });

  it("redo with feedback + Remember: stores the feedback, queues with the rules, saves the style and rules with the audit", async () => {
    const ctx = await feedbackContext(db, resultId);
    if (!ctx.ok) throw new Error(ctx.error);
    expect(ctx).toMatchObject({ type: "workout", rules: DEFAULT_EDITOR_RULES });
    expect(ctx.context.shotSources!.every((s) => sources.includes(s))).toBe(true);
    const feedback = "Show the actual reps, not me walking between machines";
    const interp = await interpretFeedback({ feedback, chips: ["faster"], style: ctx.style, rules: ctx.rules, type: ctx.type, context: ctx.context }, {}); // no key: keywords + chips
    expect(interp.source).toBe("keywords");
    const audits0 = Number((await db.query(`select count(*)::int as n from alerts where kind = 'settings-change'`)).rows[0].n);

    const r = await redoWithFeedback(db, { mediaId: resultId, feedback, chips: ["faster"], interpretation: interp, remember: true });
    expect(r).toMatchObject({ ok: true, existing: false, remembered: true });
    if (!r.ok) return;
    expect(r.summary).toEqual(expect.arrayContaining(["Only moments where you're doing reps", "Less walking between machines"]));
    const row = (await db.query(`select origin, replaces, feedback, feedback_parsed, rules, style from auto_edits where id = $1`, [r.id])).rows[0];
    expect(row).toMatchObject({ origin: "redo", replaces: firstJob, feedback });
    expect(row.feedback_parsed).toMatchObject({ chips: ["faster"], source: "keywords", remember: true, rules: { requireReps: true, avoidTransitions: true } });
    expect(row.rules).toMatchObject({ requireReps: true, avoidTransitions: true, notes: [feedback] });
    expect(row.style.shotS).toEqual(interp.styleChanges.shotS);

    // Remember: the type's rules and style changed, one audit row.
    expect(await getEditorRules(db, "workout")).toMatchObject({ requireReps: true, avoidTransitions: true, notes: [feedback] });
    expect((await getStyle(db, "workout")).shotS).toEqual(interp.styleChanges.shotS);
    const audits = (await db.query(`select message, acknowledged_at from alerts where kind = 'settings-change' order by created_at desc limit 1`)).rows;
    expect(Number((await db.query(`select count(*)::int as n from alerts where kind = 'settings-change'`)).rows[0].n)).toBe(audits0 + 1);
    expect(audits[0].message).toMatch(/^Workout edit style changed by Redo feedback/);
    expect(audits[0].message).not.toContain("walking between machines"); // never the creator's words
    expect(audits[0].acknowledged_at).not.toBeNull();

    // A double tap returns the waiting redo and remembers nothing twice.
    expect(await redoWithFeedback(db, { mediaId: resultId, feedback, chips: [], interpretation: interp, remember: true })).toMatchObject({ ok: true, id: r.id, existing: true });
    expect((await listReviewItems(db, { mediaIds: [resultId] }))[0]!.redo).toMatchObject({ byClaude: false, failed: false });

    // Later edits get the rules.
    const extra = await clip("later");
    const later = await queueAutoEdit(db, { videoType: "workout", sourceIds: [extra], style });
    if (!later.ok) throw new Error(later.error);
    expect((await db.query(`select rules from auto_edits where id = $1`, [later.id])).rows[0].rules).toMatchObject({ requireReps: true, avoidTransitions: true });
    await db.query(`update auto_edits set status = 'failed', error = 'test' where id = $1`, [later.id]);
  });

  it("the redo never pads with walking: no rhythm in these clips → it fails in plain words; the old video stays in Review", async () => {
    const pending = (await db.query(`select id from auto_edits where replaces = $1 and status = 'queued'`, [firstJob])).rows[0].id;
    const r = await runAutoEditOnce(deps([pending]));
    expect(r).toMatchObject({ kind: "failed", reason: expect.stringMatching(/^Not enough reps found in these clips/) });
    expect((await db.query(`select lifecycle from media where id = $1`, [resultId])).rows[0].lifecycle).toBe("review");
  });

  it("with reps in the clips the same rules make the edit; the new video carries the feedback", async () => {
    // The cached motion becomes a set of reps (a 1.6 s rhythm) for every source.
    const reps = { v: 1, fps: 10, motion: Array.from({ length: 120 }, (_, i) => Math.round((4 + 3 * Math.sin((2 * Math.PI * i) / 16)) * 100) / 100), luma: Array(120).fill(100), durationS: 12 };
    await db.query(`update media_analysis set summary = summary || jsonb_build_object('motion', $2::jsonb) where media_id = any($1::uuid[])`, [sources, JSON.stringify(reps)]);
    const q = await redoWithFeedback(db, { mediaId: resultId, feedback: "", chips: [], remember: false });
    if (!q.ok) throw new Error(q.error);
    const row = (await db.query(`select rules from auto_edits where id = $1`, [q.id])).rows[0];
    expect(row.rules).toMatchObject({ requireReps: true });
    const r = await runAutoEditOnce(deps([q.id]));
    expect(r.kind, JSON.stringify(r)).toBe("done");
    if (r.kind !== "done") return;
    expect((await db.query(`select lifecycle from media where id = $1`, [resultId])).rows[0].lifecycle).toBe("archived");
    resultId = r.mediaId;
  });

  it("without Remember the changes apply to this redo only", async () => {
    const before = { style: await getStyle(db, "workout"), rules: await getEditorRules(db, "workout") };
    const ctx = await feedbackContext(db, resultId);
    if (!ctx.ok) throw new Error(ctx.error);
    const interp = await interpretFeedback({ feedback: "", chips: ["no-text", "shorter"], style: ctx.style, rules: ctx.rules, type: ctx.type, context: ctx.context });
    const r = await redoWithFeedback(db, { mediaId: resultId, feedback: "", chips: ["no-text", "shorter"], interpretation: interp, remember: false });
    expect(r).toMatchObject({ ok: true, remembered: false });
    if (!r.ok) return;
    const row = (await db.query(`select style, feedback, feedback_parsed from auto_edits where id = $1`, [r.id])).rows[0];
    expect(row.style.hookText.on).toBe(false);
    expect(row.feedback).toBeNull();
    expect(row.feedback_parsed).toMatchObject({ chips: ["no-text", "shorter"], remember: false });
    expect(await getStyle(db, "workout")).toEqual(before.style);
    expect(await getEditorRules(db, "workout")).toEqual(before.rules);
    await db.query(`update auto_edits set status = 'failed', error = 'test' where id = $1`, [r.id]);
  });

  it("Styles: each learned rule and note can be removed, and Reset forgets everything (with the audit)", async () => {
    const r0 = await getEditorRules(db, "workout");
    expect(rulesSentences(r0).map((x) => x.key)).toEqual(["requireReps", "avoidTransitions", "note:0"]);
    expect(await removeLearnedRule(db, "workout", "note:0")).toMatchObject({ ok: true, rules: { notes: [] } });
    expect(await removeLearnedRule(db, "workout", "note:0")).toMatchObject({ ok: false });
    expect((await removeLearnedRule(db, "workout", "requireReps")).ok).toBe(true);
    expect(await getEditorRules(db, "workout")).toMatchObject({ requireReps: false, avoidTransitions: true });
    expect(await resetEditorRules(db, "workout")).toEqual({ ok: true });
    expect(await getEditorRules(db, "workout")).toEqual(DEFAULT_EDITOR_RULES);
    const audit = async (msg: string) => Number((await db.query(`select count(*)::int as n from alerts where kind = 'settings-change' and message = $1 and acknowledged_at is not null`, [msg])).rows[0].n);
    expect(await audit("Workout editor's learned rules reset")).toBe(1);
    expect(await audit("Workout editor forgot a note")).toBe(1);
    expect(await audit("Workout editor forgot a learned rule")).toBe(1);
    expect(await setEditorRules(db, "workout", { minRepWindowS: 9 })).toMatchObject({ ok: false });
  });

  it("vision labels are cached per file: the second ask makes no AI call; another file is asked again", async () => {
    let calls = 0;
    const client = {
      messages: {
        create: async () => {
          calls++;
          return { stop_reason: "end_turn", usage: { input_tokens: 2000, output_tokens: 100 }, content: [{ type: "text", text: JSON.stringify({ frames: [1, 2, 3, 4, 5, 6].map((frame) => ({ frame, activity: frame === 3 ? "walking" : "rep", exercise: frame === 1 ? "squat" : "" })) }) }] };
        },
      },
    } as never;
    const d = deps([], { anthropicKey: "test-key", aiClient: client, now: () => new Date("2031-03-03T12:00:00Z") });
    const id = sources[0]!;
    const key = `library/dbt-f31-s0-${run}.mp4`;
    const a = await ensureVisionLabels(d, { id, r2Key: key, durationS: 12 }, async () => src, dir);
    expect(a).toHaveLength(6);
    expect(a![2]).toMatchObject({ activity: "walking" });
    expect(a![0]).toMatchObject({ activity: "rep", exercise: "squat" });
    expect(calls).toBe(1);
    const b = await ensureVisionLabels(d, { id, r2Key: key, durationS: 12 }, async () => src, dir);
    expect(b).toEqual(a);
    expect(calls).toBe(1);
    // Cached with cost and model, next to the motion profile (which stays).
    const c = await cachedVision(db, id, key);
    expect(c).toMatchObject({ v: VISION_VERSION, model: "claude-haiku-5-5", key });
    expect(c!.costCents).toBeGreaterThan(0);
    expect((await db.query(`select count(*)::int as n from media_analysis where media_id = $1 and summary ? 'motion' and summary ? 'vision'`, [id])).rows[0].n).toBe(1);
    // A replaced file (another r2_key) is a new version: asked again. Without a key nothing is asked at all.
    await ensureVisionLabels(d, { id, r2Key: `${key}.v2`, durationS: 12 }, async () => src, dir);
    expect(calls).toBe(2);
    expect(await ensureVisionLabels({ ...d, anthropicKey: undefined }, { id: sources[1]!, r2Key: "library/none.mp4", durationS: 12 }, async () => src, dir)).toBeNull();
    expect(calls).toBe(2);

    // No answer at all (an outage) is not cached: asked again next time. An unusable answer is cached (it cost tokens).
    let down = 0;
    const failing = { messages: { create: async () => { down++; throw new Error("overloaded"); } } } as never;
    const dDown = { ...d, aiClient: failing };
    expect(await ensureVisionLabels(dDown, { id: sources[2]!, r2Key: "library/down.mp4", durationS: 12 }, async () => src, dir)).toBeNull();
    expect(await ensureVisionLabels(dDown, { id: sources[2]!, r2Key: "library/down.mp4", durationS: 12 }, async () => src, dir)).toBeNull();
    expect(down).toBe(2);
    const junk = { messages: { create: async () => { down++; return { stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 1 }, content: [{ type: "text", text: "{nope" }] }; } } } as never;
    expect(await ensureVisionLabels({ ...d, aiClient: junk }, { id: sources[2]!, r2Key: "library/junk.mp4", durationS: 12 }, async () => src, dir)).toEqual([]);
    expect(await ensureVisionLabels({ ...d, aiClient: junk }, { id: sources[2]!, r2Key: "library/junk.mp4", durationS: 12 }, async () => src, dir)).toEqual([]);
    expect(down).toBe(3);

    // Background: only while a type's rules need windows (or, F33, while the daily top-up makes templates, which
    // need the exercise labels); then the unlabelled pool clips of that type, once each.
    const fresh = [await clip("v0"), await clip("v1")];
    await setAutoEditMinQueue(db, 0); // the top-up off: no templates
    expect(await labelPoolVisionOnce({ ...d, onlyIds: fresh })).toBe(0); // no rules after the reset
    await setEditorRules(db, "workout", { requireReps: true });
    expect(await labelPoolVisionOnce({ ...d, onlyIds: fresh }, 5)).toBe(2);
    expect(calls).toBe(4);
    expect(await labelPoolVisionOnce({ ...d, onlyIds: fresh }, 5)).toBe(0);
    expect(calls).toBe(4);
    // F33: no rules, but the top-up makes templates (its default): the workout pool is labelled ahead of time.
    await resetEditorRules(db, "workout");
    await setAutoEditMinQueue(db, 4);
    const more = [await clip("v2"), await clip("v3")];
    expect(await labelPoolVisionOnce({ ...d, onlyIds: more }, 5)).toBe(2);
    expect(calls).toBe(6);
    // While Claude's cloud sessions edit (EDITOR_API_TOKEN set), the tick labels nothing ahead of time.
    const later = [await clip("v4")];
    expect((await drainAutoEdits({ ...d, onlyIds: later }, { cloudEditor: true })).labelled).toBe(0);
    expect(calls).toBe(6);
    expect((await drainAutoEdits({ ...d, onlyIds: later })).labelled).toBe(1);
    expect(calls).toBe(7);
  });

  it("vision labels: a storage error or time-out is not remembered as unreadable; that clip rests and is tried again, a broken file is remembered", async () => {
    let calls = 0;
    const client = { messages: { create: async () => { calls++; return { stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 1 }, content: [{ type: "text", text: JSON.stringify({ frames: [1, 2, 3, 4, 5, 6].map((frame) => ({ frame, activity: "rep", exercise: "" })) }) }] }; } } } as never;
    await setAutoEditMinQueue(db, 4); // the top-up makes templates: the workout pool gets labels
    const down = await clip("t-down");
    const slow = await clip("t-slow");
    const bad = await clip("t-bad");
    const key = (tag: string) => `library/dbt-f31-${tag}-${run}.mp4`;
    let broken = true;
    const got: string[] = [];
    const flaky: MediaStorage = {
      download: async (k, to) => {
        got.push(k);
        if (broken && k === key("t-down")) throw new Error("storage: 503");
        writeFileSync(to, k);
      },
      upload: async () => {},
    };
    const frames: AutoEditRunner["frames"] = async (p, d, dir2) => {
      const k = readFileSync(p, "utf8");
      if (broken && k === key("t-slow")) throw new FixError("too slow", "timeout");
      if (k === key("t-bad")) throw new FixError("The clip's frames couldn't be read.");
      return runner.frames!(p, d, dir2);
    };
    const tick = (min: number) =>
      labelPoolVisionOnce({ ...deps([down, slow, bad], { anthropicKey: "test-key", aiClient: client, storage: flaky, runner: { ...runner, frames } }), now: () => new Date(Date.parse("2031-04-04T12:00:00Z") + min * 60_000) }, 5);
    const model = async (id: string) => (await db.query(`select summary->'vision'->>'model' as m from media_analysis where media_id = $1 and summary ? 'vision'`, [id])).rows[0]?.m ?? null;

    expect(await tick(0)).toBe(1); // the broken file: remembered
    expect([await model(down), await model(slow), await model(bad)]).toEqual([null, null, "frames-unreadable"]);
    expect(got).toHaveLength(3);
    expect(await tick(1)).toBe(0); // resting: not every tick
    expect(got).toHaveLength(3);
    broken = false;
    expect(await tick(6)).toBe(2);
    expect([await model(down), await model(slow)]).toEqual(["claude-haiku-5-5", "claude-haiku-5-5"]);
    expect(calls).toBe(2);
  });
});
