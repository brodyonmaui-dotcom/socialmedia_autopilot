import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeEditAlerts, cloudState, discardAutoEdit, getCloudNotes, listCloudClips, listReviewItems, probe, removeCloudNote, requestCloudRedo, runEdl, studioFonts, unmarkExample, type Edl, type QaResult } from "@autopilot/media";
import { HAS_FFMPEG } from "../../../../packages/media/src/__tests__/ffmpeg-available.js";
import { makeClip } from "../../../../packages/media/src/__tests__/synthetic-clips.js";
import { editorCancel, editorClips, editorComplete, editorEditStatus, editorFile, editorHandIn, editorSign, editorState, type EditorDeps } from "../../../web/lib/editor/api.js";
import { fakeStorage } from "../../../web/lib/uploads/__tests__/fake-storage.js";
import { runAutoEditOnce, runAutoEditPlanOnce } from "../jobs/auto-edit.js";
import { runMediaIngestOnce, type IngestRunner } from "../jobs/media-ingest.js";

/**
 * A cloud edit from hand-in to Review and back through Redo, on the dev DB (migrated through 0026) in ONE rolled-back
 * transaction: the web's real API cores, the worker's real ingest, a fake R2. The last test renders and ingests with
 * real ffmpeg.
 */
const url = process.env.DATABASE_URL;
const quiet = () => {};
const post = (body: unknown) => new Request("http://local/x", { method: "POST", body: JSON.stringify(body) });

describe.skipIf(!url)("cloud edits (db, fake R2)", () => {
  let pool: pg.Pool;
  let db: pg.PoolClient;
  const run = randomUUID().slice(0, 8);
  const dir = mkdtempSync(join(tmpdir(), "autopilot-cloud-"));
  const storage = fakeStorage();
  let d: EditorDeps;
  let n = 0;

  const clip = async (o: { lifecycle?: string; type?: string | null; role?: string; durationS?: number; exampleFor?: string } = {}) =>
    String(
      (
        await db.query(
          `insert into media (content_hash, source_path, r2_key, duration_s, status, role, lifecycle, video_type, example_for, pillar, captured_at)
           values ($1, $2, $3, $4, 'ready', $5, $6, $7, $8, 'gym', now()) returning id`,
          [`cloud-${run}-${++n}`, `IMG_${n}.mov`, `library/cloud-${run}-${n}.mp4`, o.durationS ?? 30, o.role ?? "raw", o.lifecycle ?? "new", o.type ?? null, o.exampleFor ?? null],
        )
      ).rows[0].id,
    );
  const gym = (id: string, over: Record<string, unknown> = {}, edl: Partial<Edl> = {}) => ({
    template: "gym-edit",
    videoType: "workout",
    caption: `last set felt slower than it looks… ${++n}`,
    title: `The slow last set ${n}`,
    note: "One uncut set.",
    edl: { v: 1, fit: "fill", clips: [{ mediaId: id, inS: 2, outS: 12, speed: 1 }], texts: [], sound: null, originalVolume: 1, coverS: 3, ...edl },
    ...over,
  });
  const runner: IngestRunner = {
    async strip(i, o) {
      copyFileSync(i, o);
      return { capturedAt: null };
    },
    probeClean: async () => ({ probe: { width: 1080, height: 1920, fps: 30, durationS: 10, hasAudio: true, hasLocationTags: false } as never, locationKeys: [], deviceKeys: [] }),
    async posterAndFingerprint(_p, jpg) {
      writeFileSync(jpg, "jpg");
      return { posterOk: true, fingerprint: null };
    },
    qa: async () => ({}) as QaResult,
  };
  const uploadOf = async (id: string) => (await db.query(`select upload_id from auto_edits where id = $1`, [id])).rows[0].upload_id as string;
  const json = async (r: Response) => ({ status: r.status, body: (await r.json()) as any });
  /** Hand in → send the part to the fake R2 (what the signed link does) → complete → the worker's ingest. */
  const handIn = async (plan: object, bytes = new TextEncoder().encode(`video ${randomUUID()}`), over: { runner?: IngestRunner } = {}) => {
    const open = await json(await editorHandIn(d, post({ ...plan, sizeBytes: bytes.byteLength })));
    if (!open.body.id) throw new Error(JSON.stringify(open.body));
    const id = open.body.id as string;
    const signed = await json(await editorSign(d, id, post({ parts: [1] })));
    expect(signed.body.urls).toHaveLength(1);
    const up = await uploadOf(id);
    const u = (await db.query(`select r2_key, s3_upload_id from uploads where id = $1`, [up])).rows[0];
    await storage.uploadPart(u.r2_key, u.s3_upload_id, 1, bytes);
    expect((await json(await editorComplete(d, id))).body).toEqual({ status: "uploaded" });
    const r = await runMediaIngestOnce({ db, storage, runner: over.runner ?? runner, hasFfmpeg: async () => true, onlyUploadIds: [up], log: quiet });
    return { id, r };
  };
  const media = async (id: string) => (await db.query(`select * from media where id = $1`, [id])).rows[0];

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    db = await pool.connect();
    await db.query("begin");
    await db.query("delete from settings where key = 'cloud_editor_notes'");
    d = {
      db,
      storage,
      direct: {
        presignPart: async (key, _u, part) => `https://r2.invalid/${key}?part=${part}`,
        listParts: async (_k, uploadId) => [...(storage.open.get(uploadId)?.parts ?? new Map<number, Uint8Array>()).entries()].map(([p, b]) => ({ n: p, etag: `"etag-${uploadId}-${p}"`, size: b.byteLength })),
      },
      signGet: async (key, ttl) => `https://r2.invalid/${key}?ttl=${ttl}`,
      timeZone: "UTC",
      blocklist: ["Secretville"],
      log: quiet,
    };
  });
  afterAll(async () => {
    if (db) {
      await db.query("rollback");
      db.release();
    }
    await pool?.end();
    rmSync(dir, { recursive: true, force: true });
  });

  it("lists his clips, untyped and Ready ones too, never examples, archived or finished edits", async () => {
    const ids = { untyped: await clip(), ready: await clip({ lifecycle: "ready", role: "final" }), used: await clip({ lifecycle: "used" }), archived: await clip({ lifecycle: "archived" }), example: await clip({ exampleFor: "gym-edit", lifecycle: "archived" }) };
    const onlyIds = Object.values(ids);
    const seen = async (includeUsed: boolean) => (await listCloudClips(db, { onlyIds, includeUsed })).map((c) => c.id).sort();
    expect(await seen(false)).toEqual([ids.untyped, ids.ready].sort());
    expect(await seen(true)).toEqual([ids.untyped, ids.ready, ids.used].sort());
    const viaApi = (await json(await editorClips(d, "http://x/?days=1&limit=300"))).body.clips.find((c: any) => c.id === ids.untyped);
    expect(viaApi).toMatchObject({ videoType: null, lifecycle: "new", day: new Date().toISOString().slice(0, 10), shown: [] });
    // Links: his clips and the examples (to study); nothing archived, nothing made up.
    expect((await editorFile(d, `http://x/?id=${ids.untyped}`)).status).toBe(200);
    expect((await editorFile(d, `http://x/?id=${ids.example}`)).status).toBe(200);
    expect((await editorFile(d, `http://x/?id=${ids.archived}`)).status).toBe(404);
    expect((await editorFile(d, `http://x/?id=${randomUUID()}`)).status).toBe(404);
  });

  it("'Not an example' puts a clip back where editors can see it", async () => {
    const id = await clip({ exampleFor: "gym-edit", lifecycle: "archived" });
    await unmarkExample(db, [id]);
    expect(await media(id)).toMatchObject({ example_for: null, lifecycle: "new" });
    expect(await listCloudClips(db, { onlyIds: [id] })).toHaveLength(1);
  });

  it("refuses an edit that breaks a rule, names a place, or uses a clip that isn't his to use; nothing is stored", async () => {
    const id = await clip();
    const before = (await db.query(`select (select count(*) from uploads) u, (select count(*) from auto_edits) a`)).rows[0];
    const errors = async (p: object) => ((await json(await editorHandIn(d, post({ ...p, sizeBytes: 10 })))).body.errors ?? []).join("\n") as string;
    expect(await errors(gym(id, {}, { originalVolume: 0 }))).toMatch(/real sound/);
    expect(await errors(gym(id, { caption: "training in Secretville" }))).toMatch(/Caption: .*private term/);
    expect(await errors(gym(id, { title: "Leg day at Example Fitness" }))).toMatch(/Title: .*place/);
    expect(await errors(gym(id, { caption: "follow for more" }))).toMatch(/call to action/);
    expect(await errors(gym(id, { template: "montage" }))).toMatch(/template/);
    expect(await errors(gym(await clip({ exampleFor: "workout", lifecycle: "archived" })))).toMatch(/can't be used/);
    expect(await errors(gym(await clip({ lifecycle: "posted", role: "final" })))).toMatch(/is posted/);
    expect(await errors(gym(await clip({ type: "yap" })))).toMatch(/marked yap/);
    expect(await errors(gym(id, {}, { clips: [{ mediaId: id, inS: 25, outS: 40, speed: 1 }] }))).toMatch(/30 s long/);
    expect((await editorHandIn(d, post(gym(id)))).status).toBe(400); // no size
    expect((await json(await editorHandIn(d, post({ ...gym(id), checkOnly: true })))).body).toMatchObject({ ok: true });
    expect((await db.query(`select (select count(*) from uploads) u, (select count(*) from auto_edits) a`)).rows[0]).toEqual(before);
  });

  it("lands in Review with Claude's caption, never on the calendar; the clip is used once the edit is posted", async () => {
    const src = await clip();
    const plan = gym(src);
    const { id, r } = await handIn(plan);
    expect(r.kind).toBe("done");
    const mediaId = (r as { mediaId: string }).mediaId;
    expect(await media(mediaId)).toMatchObject({ lifecycle: "review", role: "final", video_type: "workout", folder: "Claude edits", derived_from: src, pillar: "gym" });
    expect((await db.query(`select 1 from batch_items where media_id = $1`, [mediaId])).rows).toHaveLength(0);
    const [item] = await listReviewItems(db, { mediaIds: [mediaId] });
    expect(item).toMatchObject({ autoEditId: id, template: "gym-edit", sourceIds: [src], cloud: { caption: plan.caption, title: plan.title, note: "One uncut set." }, tiktokAsDraft: true });
    expect(item!.edl!.clips[0]!.mediaId).toBe(src); // Studio can open it
    expect((await json(await editorEditStatus(d, id))).body).toMatchObject({ status: "done", outcome: "waiting" });

    // The same part of the clip, or the same words, can't go out twice; another part can.
    const again = await json(await editorHandIn(d, post({ ...gym(src), sizeBytes: 5 })));
    expect(again.body.errors.join()).toMatch(/already shows that part/);
    const other = await json(await editorHandIn(d, post({ ...gym(src, { caption: plan.caption }, { clips: [{ mediaId: src, inS: 14, outS: 24, speed: 1 }] }), sizeBytes: 5 })));
    expect(other.body.errors).toEqual(["That caption was already used this month."]);

    // Approved and posted: the source is used up (the existing lifecycle trigger).
    await db.query(`update media set lifecycle = 'ready' where id = $1`, [mediaId]);
    const batch = (await db.query(`insert into batches (week_start) values ('2031-01-06') on conflict do nothing returning id`)).rows[0]?.id ?? (await db.query(`select id from batches limit 1`)).rows[0].id;
    await db.query(`insert into batch_items (batch_id, media_id, platform, status) values ($1, $2, 'instagram', 'published')`, [batch, mediaId]);
    expect((await media(src)).lifecycle).toBe("used");
  });

  /** Approve → post, as the calendar does. */
  const postIt = async (mediaId: string) => {
    await db.query(`update media set lifecycle = 'ready' where id = $1 and lifecycle = 'review'`, [mediaId]);
    const batch = (await db.query(`insert into batches (week_start) values ('2031-02-03') returning id`)).rows[0].id;
    const item = (await db.query(`insert into batch_items (batch_id, media_id, platform, status) values ($1, $2, 'youtube', 'approved') returning id`, [batch, mediaId])).rows[0].id;
    expect((await media(mediaId)).lifecycle).toBe("scheduled");
    await db.query(`update batch_items set status = 'published' where id = $1`, [item]);
    expect((await media(mediaId)).lifecycle).toBe("posted");
  };

  // The uploader files most things as "final": an hour of podcast must work the same either way.
  it.each(["raw", "final"] as const)("a long talking take (%s) gives short after short: used after the first post, still free where nothing was shown", async (role) => {
    const pod = await clip({ type: "yap", durationS: 3600, role });
    await db.query(`update media set width = 1920, height = 1080, qa = '{"probe":{"rotation":90}}' where id = $1`, [pod]);
    const talk = (ranges: Array<[number, number]>, over: Record<string, unknown> = {}) => gym(pod, { template: "talking", videoType: "yap", ...over }, { clips: ranges.map(([inS, outS]) => ({ mediaId: pod, inS, outS, speed: 1 as const })), audio: "voice", coverS: 1 } as Partial<Edl>);
    const errors = async (p: object) => ((await json(await editorHandIn(d, post({ ...p, checkOnly: true })))).body.errors ?? []).join("\n") as string;
    const listed = async () => (await listCloudClips(db, { onlyIds: [pod] }))[0];
    const mediaOf = (h: { r: unknown }) => (h.r as { mediaId: string }).mediaId;

    const first = await handIn(talk([[100, 120], [130, 140]]));
    await postIt(mediaOf(first));
    expect((await media(pod)).lifecycle).toBe("used");
    // Listed without --used, with what is gone and the size it plays at.
    expect(await listed()).toMatchObject({ lifecycle: "used", shown: [[100, 120], [130, 140]], width: 1080, height: 1920 });

    // Nothing the posted short showed, not even a second of it; right up to its edge is fine.
    expect(await errors(talk([[119.5, 135]]))).toMatch(/earlier video already shows/);
    expect(await errors(talk([[139.8, 150]]))).toMatch(/earlier video already shows/);
    expect(await errors(talk([[120, 130]]))).toBe("");
    const second = await handIn(talk([[120, 130]]));
    expect(second.r.kind).toBe("done");

    // Waiting in Review counts; a discarded one gives its footage back; its own Redo may reuse it.
    expect(await errors(talk([[121, 131]]))).toMatch(/earlier video already shows/);
    const redo = (await requestCloudRedo(db, mediaOf(second), { feedback: "shorter", chips: [], chipLabels: [], remember: false })) as { id: string };
    const third = await handIn(talk([[120, 129]], { redoId: redo.id }));
    expect(third.r.kind).toBe("done");
    expect((await listed())!.shown).toEqual([[100, 120], [120, 129], [130, 140]]);
    const spare = await handIn(talk([[500, 520]]));
    expect(await discardAutoEdit(db, mediaOf(spare))).toEqual({ ok: true });
    expect(await errors(talk([[500, 520]]))).toBe("");

    // The next short is approved and posted like any other; the raw take just stays used.
    await postIt(mediaOf(third));
    expect((await media(pod)).lifecycle).toBe("used");

    // A Studio video of it counts too, posted or not; so does a copy that doesn't say which part it took.
    const studio = async (params: object, lifecycle: string) => {
      const m = await clip({ role: "final", lifecycle });
      await db.query(`insert into media_edits (kind, source_media_id, params, status, result_media_id) values ('studio', $1, $2::jsonb, 'done', $3)`, [pod, JSON.stringify(params), m]);
      return m;
    };
    await studio({ clips: [{ mediaId: pod, inS: 700, outS: 720 }] }, "posted");
    const dropped = await studio({ clips: [{ mediaId: pod, inS: 800, outS: 820 }] }, "archived");
    expect(dropped).toBeTruthy();
    expect(await errors(talk([[710, 730]]))).toMatch(/earlier video already shows/);
    expect(await errors(talk([[800, 820]]))).toBe("");
    await studio({ trimStartS: 5 }, "posted");
    expect(await errors(talk([[2000, 2020]]))).toMatch(/earlier video already shows/);
  });

  it("a used gym clip or a used short finished video stays closed", async () => {
    const used = await clip({ lifecycle: "used", type: "workout" });
    const finalYap = await clip({ lifecycle: "used", type: "yap", role: "final" });
    expect(await listCloudClips(db, { onlyIds: [used, finalYap] })).toEqual([]);
    const errors = async (p: object) => ((await json(await editorHandIn(d, post({ ...p, checkOnly: true })))).body.errors ?? []).join("\n") as string;
    expect(await errors(gym(used))).toMatch(/is used, so it can't be used/);
    expect(await errors(gym(finalYap, { template: "talking", videoType: "yap" }, { audio: "voice" } as Partial<Edl>))).toMatch(/is used, so it can't be used/);
  });

  it("Redo waits for Claude (never the app's own editor), carries his words, and replaces the old video", async () => {
    const src = await clip();
    const first = await handIn(gym(src));
    const oldMedia = (first.r as { mediaId: string }).mediaId;
    const redo = await requestCloudRedo(db, oldMedia, { feedback: "Start on the first rep", chips: ["shorter"], chipLabels: ["Shorter"], remember: true });
    expect(redo).toMatchObject({ ok: true, existing: false, remembered: true });
    const redoId = (redo as { id: string }).id;
    expect(await requestCloudRedo(db, oldMedia, { feedback: "", chips: [], chipLabels: [], remember: false })).toMatchObject({ existing: true, id: redoId });
    expect(await runAutoEditOnce({ db, storage, onlyIds: [redoId], log: quiet, hasFfmpeg: async () => true })).toEqual({ kind: "idle" });

    const state = (await json(await editorState(d))).body;
    expect(state.redos).toEqual([expect.objectContaining({ redoId, feedback: "Start on the first rep", chips: ["shorter"], previous: expect.objectContaining({ edl: expect.objectContaining({ v: 1 }) }) })]);
    expect(state.notes).toEqual([expect.objectContaining({ text: "Shorter. Start on the first rep", videoType: "workout" })]);

    // The redo may reuse the same footage; the old video leaves Review when the new one arrives.
    const second = await handIn(gym(src, { redoId }, { clips: [{ mediaId: src, inS: 3, outS: 11, speed: 1 }] }));
    expect(second.id).toBe(redoId);
    const newMedia = (second.r as { mediaId: string }).mediaId;
    expect((await media(oldMedia)).lifecycle).toBe("archived");
    expect((await media(newMedia)).lifecycle).toBe("review");
    expect((await cloudState(db)).redos).toEqual([]);
    expect((await json(await editorHandIn(d, post({ ...gym(src, { redoId }), sizeBytes: 5 })))).body.errors).toEqual(["That redo isn't waiting any more."]);

    expect(await removeCloudNote(db, redoId)).toBe(true);
    expect(await getCloudNotes(db)).toEqual([]);
    // Discarding a video drops its waiting redo.
    const r3 = await requestCloudRedo(db, newMedia, { feedback: "x", chips: [], chipLabels: [], remember: false });
    expect(await discardAutoEdit(db, newMedia)).toEqual({ ok: true });
    expect((await db.query(`select status from auto_edits where id = $1`, [(r3 as { id: string }).id])).rows[0].status).toBe("failed");
  });

  it("two versions of one talking video: same footage and caption, other words on screen; each redone on its own", async () => {
    const src = await clip({ type: "yap", durationS: 60 });
    const words = { words: [["you", 0.2, 0.4], ["can't", 0.4, 0.8]] as Array<[string, number, number]> };
    const plan = gym(src, { template: "talking", videoType: "yap" }, { audio: "voice", texts: [{ text: "you can't kill it", startS: 0, endS: 3, position: "top", style: "bold", bg: "shadow", y: 0.2 }], clips: [{ mediaId: src, inS: 0, outS: 30, speed: 1 }] });
    const withWords = { ...plan, edl: { ...plan.edl, captions: words } };
    const errors = async (p: object) => ((await json(await editorHandIn(d, post({ ...p, checkOnly: true })))).body.errors ?? []).join("\n") as string;
    const a = await handIn(plan);
    const aMedia = (a.r as { mediaId: string }).mediaId;
    expect(await errors(withWords)).toMatch(/another edit already shows that part/);
    expect(await errors({ ...plan, variantOf: a.id })).toMatch(/exactly a version he already has/);
    expect(await errors({ ...withWords, variantOf: randomUUID() })).toMatch(/isn't waiting in Review/);
    expect(await errors({ ...withWords, variantOf: a.id, edl: { ...withWords.edl, captions: { words: [["Secretville", 0.2, 0.9]] } } })).toMatch(/Captions: /);
    const b = await handIn({ ...withWords, variantOf: a.id });
    const bMedia = (b.r as { mediaId: string }).mediaId;
    const versions = async () => Object.fromEntries((await listReviewItems(db, { mediaIds: [aMedia, bMedia] })).map((i) => [i.mediaId, i.version]));
    expect(await versions()).toEqual({ [aMedia]: { family: a.id, label: "A" }, [bMedia]: { family: a.id, label: "B" } });

    // B is posted; the take is used now. A can still be redone, stays version A, and the long note arrives whole.
    await postIt(bMedia);
    expect((await media(src)).lifecycle).toBe("used");
    const said = "Leave my pauses in. ".repeat(60).trim();
    const redo = (await requestCloudRedo(db, aMedia, { feedback: said, chips: [], chipLabels: [], remember: false })) as { id: string };
    expect((await cloudState(db)).redos.find((r) => r.redoId === redo.id)!.feedback).toBe(said);
    const again = await handIn({ ...plan, redoId: redo.id });
    const [item] = await listReviewItems(db, { mediaIds: [(again.r as { mediaId: string }).mediaId] });
    expect(item!.version).toEqual({ family: a.id, label: "A" });
    expect((await media(aMedia)).lifecycle).toBe("archived");
    expect(await errors({ ...withWords, caption: "something else", title: "Another title" })).toMatch(/already shows part/);
  });

  it("a finished edit raises one 'New edit' alert; it closes once he has decided", async () => {
    await db.query("update alerts set acknowledged_at = now() where kind = 'edit-ready' and acknowledged_at is null");
    const open = async () => (await db.query("select message from alerts where kind = 'edit-ready' and acknowledged_at is null")).rows.map((r) => r.message);
    const plan = gym(await clip());
    const { id, r } = await handIn(plan);
    expect(await open()).toEqual([`“${plan.title}” is in Review.`]);
    // Outside this test every edit has its own moment; here they all share the one transaction's now().
    await db.query("update auto_edits set finished_at = finished_at - interval '1 day' where id <> $1", [id]);
    await closeEditAlerts(db);
    expect(await open()).toHaveLength(1); // still waiting for him
    await discardAutoEdit(db, (r as { mediaId: string }).mediaId);
    await closeEditAlerts(db);
    expect(await open()).toEqual([]);
  });

  it("a video the app itself made is redone the usual way (null here)", async () => {
    const m = await clip({ role: "final", lifecycle: "review" });
    await db.query(`insert into auto_edits (video_type, source_ids, style, seed, status, result_media_id, finished_at) values ('workout', $1::uuid[], '{}', 1, 'done', $2, now())`, [[await clip()], m]);
    expect(await requestCloudRedo(db, m, { feedback: "x", chips: [], chipLabels: [], remember: true })).toBeNull();
  });

  it("a failed or cancelled hand-in says so and files nothing; a failed redo stays open", async () => {
    const src = await clip();
    const located: IngestRunner = { ...runner, probeClean: async (p) => ({ ...(await runner.probeClean(p)), locationKeys: ["location"] }) };
    const bad = await handIn(gym(src), undefined, { runner: located });
    expect(bad.r.kind).toBe("failed");
    expect((await json(await editorEditStatus(d, bad.id))).body).toMatchObject({ status: "failed", error: expect.stringContaining("Location"), outcome: null });

    const open = (await json(await editorHandIn(d, post({ ...gym(src), sizeBytes: 9 })))).body.id as string;
    expect((await json(await editorCancel(d, open))).body).toEqual({ status: "cancelled" });
    expect((await editorComplete(d, open)).status).toBe(404);

    const ok = await handIn(gym(src));
    const redo = (await requestCloudRedo(db, (ok.r as { mediaId: string }).mediaId, { feedback: "again", chips: [], chipLabels: [], remember: false })) as { id: string };
    await handIn(gym(src, { redoId: redo.id }), undefined, { runner: located });
    expect((await cloudState(db)).redos).toEqual([expect.objectContaining({ redoId: redo.id, lastError: expect.stringContaining("Location") })]);
    expect((await handIn(gym(src, { redoId: redo.id }))).r.kind).toBe("done");
  });

  it("the app's own daily top-up stands down while Claude edits", async () => {
    expect(await runAutoEditPlanOnce(db, { have: 0, onlyIds: [], cloudEditor: true })).toMatchObject({ queued: 0, skipped: "cloud-editor" });
  });

  it.skipIf(!HAS_FFMPEG)("for real: a rendered edit goes through the real strip, location check and cover frame", async () => {
    const raw = await makeClip(dir, "gym-set"); // 8 s
    const src = await clip({ durationS: 8 });
    const plan = gym(src, {}, { clips: [{ mediaId: src, inS: 0.5, outS: 7.8, speed: 1 }], texts: [{ text: "one honest set", startS: 0, endS: 2, position: "bottom", style: "bold", bg: "shadow" }] });
    const out = join(dir, "out.mp4");
    const fonts = studioFonts();
    await runEdl(plan.edl as Edl, { clipPaths: [raw], fontPath: fonts.bold, plainFontPath: fonts.plain, outPath: out });
    expect((await probe(out)).height).toBe(1920);
    const { ffmpegIngestRunner } = await import("../jobs/media-ingest.js");
    const { r } = await handIn(plan, readFileSync(out), { runner: ffmpegIngestRunner });
    expect(r.kind).toBe("done");
    const m = await media((r as { mediaId: string }).mediaId);
    expect(m).toMatchObject({ lifecycle: "review", width: 1080, height: 1920 });
    expect(m.poster_key).toMatch(/^posters\//);
  }, 60_000);
});
