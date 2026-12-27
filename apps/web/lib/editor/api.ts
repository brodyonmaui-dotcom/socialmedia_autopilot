// Route cores for /app/api/editor (server only): what a cloud session may do. Read the usable clips, sounds and the
// creator's feedback; hand in a finished edit, which the worker files in Review; sort the creator's words into short
// rules. There is deliberately no way here to approve, schedule, publish, change other settings or delete. Deps are
// injected so the rules are testable.
import {
  cantRedo,
  checkCloudHandIn,
  cloudEditStatus,
  cloudPlan,
  cloudFileKey,
  cloudState,
  cloudUploadId,
  failCloudEdit,
  pageCloudClips,
  listCloudSounds,
  openCloudEdit,
  type CloudEditInput,
  type CloudLint,
  localDay,
} from "@autopilot/media/src/cloud-edits.js";
import { getEditorRules, getGymSplit, refileExamples, rulesSentences } from "@autopilot/media/src/auto-edit-store.js";
import { saveClipNotes } from "@autopilot/media/src/cloud-clips.js";
import { heardTakes, saveMoments } from "@autopilot/media/src/cloud-moments.js";
import { cantAsk, noteWork, openAsks, sessionAsks, sessionSeen, WORK_STAGES, type WorkStage } from "@autopilot/media/src/cloud-queue.js";
import { asHeard, getHeard, saveHeard } from "@autopilot/media/src/cloud-words.js";
import { saveHeardSounds } from "@autopilot/media/src/cloud-sounds.js";
import { changeCloudRules } from "@autopilot/media/src/cloud-memory.js";
import type { MultipartStorage } from "@autopilot/media/src/storage.js";
import { lintText } from "@autopilot/research";
import type { Db as SoundsDb } from "../sounds/sounds.js";
import { handleSoundUpload } from "../sounds/upload.js";
import { abortUpload, completeUpload, signParts, startUpload, type Queryable } from "../uploads/data.js";
import { readDiary } from "@autopilot/media/src/upload-diary.js";
import type { DirectStorage } from "../uploads/direct.js";
import { isUuid } from "../uploads/validate.js";
import { editorJson as json } from "./auth.js";
import { remakeBriefs } from "../platforms/ig-remakes.js";
import { loadPerformance, resultsFor } from "./performance.js";

/** A finished edit is at most 90 s of 1080x1920: far below this. */
export const EDIT_MAX_BYTES = 400 * 1024 ** 2;
/** Download links work this long. */
export const FILE_TTL_S = 60 * 60;
const BODY_MAX = 200_000;
/** A transcript of a long talk with every word's time. */
const WORDS_BODY_MAX = 4_000_000;

export interface EditorDeps {
  db: Queryable;
  storage: MultipartStorage | null;
  direct: DirectStorage | null;
  /** Stores one small file whole (a sound). */
  put?: ((key: string, body: Uint8Array, contentType: string) => Promise<void>) | null;
  signGet: ((key: string, ttlS: number) => Promise<string>) | null;
  timeZone?: string;
  /** Whether the phone gets a buzz when an edit is ready (so a session can say what's missing). */
  phone?: () => Promise<{ ready: boolean; devices: number; last: string | null }>;
  blocklist: string[];
  log?: (l: string) => void;
}

/** The app's own caption lint, errors only (voice.md + the location boundary). */
export function cloudLint(blocklist: string[]): CloudLint {
  return (text, kind) =>
    lintText({ text, kind: kind === "speech" ? "hook" : kind, ...(kind === "caption" ? { platform: "instagram" as const } : {}), blocklist })
      .issues.filter((i) => i.severity === "error" && (kind !== "speech" || i.rule.startsWith("privacy.")))
      .map((i) => i.message);
}

async function readBody(req: Request, max = BODY_MAX): Promise<Record<string, unknown> | null> {
  try {
    const t = await req.text();
    if (t.length > max) return null;
    const v = JSON.parse(t || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

export async function editorState(d: EditorDeps): Promise<Response> {
  const [state, asks, split, workout, physique, phone, perf, captions] = await Promise.all([
    cloudState(d.db),
    openAsks(d.db),
    getGymSplit(d.db),
    getEditorRules(d.db, "workout"),
    getEditorRules(d.db, "physique"),
    (d.phone?.() ?? Promise.resolve(null)).catch(() => null),
    // Numbers are a help, never a reason to stop editing.
    loadPerformance(d.db, { timeZone: d.timeZone }).catch((err: unknown) => {
      console.error(`editor state: performance failed: ${(err as Error).name}`);
      return null;
    }),
    d.db.query(`select caption from (select caption, max(created_at) as at from batch_items where platform = 'instagram' and caption <> '' group by caption) c order by at desc limit 25`),
  ]);
  // He asked for a new try of a posted reel: how the old one was cut and how it did.
  const briefs = await remakeBriefs(d.db, asks).catch((err: unknown) => {
    console.error(`editor state: remakes failed: ${(err as Error).name}`);
    return new Map();
  });
  return json(200, {
    ...state,
    // What he asked for, in the order to make it. The ones that couldn't be made wait for him, not for a session.
    asks: asks.filter((a) => !a.cant && !a.filing).map((a) => (briefs.has(a.id) ? { ...a, remakeBrief: briefs.get(a.id) } : a)),
    recent: state.recent.map((e) => ({ ...e, results: perf ? resultsFor(perf.posts, e.mediaId, perf.skips) : [] })),
    // What the creator taught the app's own editor before Claude took over counts too.
    learnedBefore: [...new Set([...rulesSentences(workout), ...rulesSentences(physique)].map((r) => r.text))],
    performance: perf?.view ?? null,
    phone,
    gymSplit: split,
    recentCaptions: (captions.rows as Array<{ caption: string }>).map((r) => r.caption),
  });
}

/** POST { add, change, drop, read }: the session turns what the creator said into short rules (Edit styles shows them). */
export async function editorRules(d: EditorDeps, req: Request): Promise<Response> {
  const body = await readBody(req);
  if (!body) return json(400, { errors: ["Send the rules as JSON."] });
  const lint = cloudLint(d.blocklist);
  const r = await changeCloudRules(d.db, body, (t) => lint(t, "speech"));
  return r.ok ? json(200, r) : json(422, { errors: r.errors });
}

/** POST { notes, examples, sounds }: one line per video looked at or sound listened to, and examples filed under the format they show. */
export async function editorClipNotes(d: EditorDeps, req: Request): Promise<Response> {
  const body = await readBody(req);
  if (!body || (body.notes === undefined && body.examples === undefined && body.sounds === undefined)) return json(400, { errors: ["Send { notes: [...], examples: [...], sounds: [...] }."] });
  const lint = cloudLint(d.blocklist);
  let saved = 0;
  let filed = 0;
  let heard = 0;
  if (body.examples !== undefined) {
    const r = await refileExamples(d.db, body.examples);
    if (!r.ok) return json(422, { errors: r.errors });
    filed = r.filed;
  }
  if (body.notes !== undefined) {
    const r = await saveClipNotes(d.db, body.notes, (t) => lint(t, "speech"));
    if (!r.ok) return json(422, { errors: r.errors });
    saved = r.saved;
  }
  if (body.sounds !== undefined) {
    const r = await saveHeardSounds(d.db, body.sounds, (t) => lint(t, "speech"));
    if (!r.ok) return json(422, { errors: r.errors });
    heard = r.saved;
  }
  return json(200, { ok: true, saved, filed, heard });
}

export async function editorClips(d: EditorDeps, url: string): Promise<Response> {
  const q = new URL(url, "http://local").searchParams;
  const n = (k: string) => (q.has(k) && Number.isFinite(Number(q.get(k))) ? Number(q.get(k)) : undefined);
  const type = q.get("type");
  const { clips, total } = await pageCloudClips(d.db, { sinceDays: n("days"), limit: n("limit"), skip: n("skip"), videoType: type || null, includeUsed: q.get("used") === "1", unseen: q.get("new") === "1" });
  const heard = await heardTakes(d.db);
  // The creator's own day, worked out here so the session never needs (or learns) the time zone.
  return json(200, { total, clips: clips.map((c) => ({ ...c, day: localDay(c.recordedAt, d.timeZone), heard: heard.has(c.id) })) });
}

/**
 * POST { here } | { left } | { asks } | { id, stage, name? } | { id, cant }: how the work is going, so Review can say what's being made
 * and when it's ready. Answers `busy` when another session (`by`) is at work: this one should stay out. `cant` = why a request or a redo can't be made (he reads it in Review).
 */
export async function editorProgress(d: EditorDeps, req: Request): Promise<Response> {
  const body = await readBody(req);
  if (!body) return json(400, { errors: ["Send JSON."] });
  const lint = cloudLint(d.blocklist);
  // Which session is talking: a name it made up for itself.
  const by = typeof body.by === "string" && /^[\w-]{8,64}$/.test(body.by) ? body.by : null;
  let busy = false;
  if (body.asks === true) ({ busy } = await sessionAsks(d.db, { nothing: body.nothing === true, by }));
  else if (body.here === true || body.left === true) ({ busy } = await sessionSeen(d.db, { left: body.left === true, by }));
  else if (typeof body.id !== "string" || !body.id || body.id.length > 60) return json(400, { errors: ["id: the request or redo this is about."] });
  else if (typeof body.cant === "string") {
    const why = body.cant.trim();
    const bad = why ? lint(why, "speech") : ["say why, in a sentence or two"];
    if (bad.length) return json(422, { errors: bad });
    if (!(await cantAsk(d.db, body.id, why)) && !(await cantRedo(d.db, body.id, why))) return json(404, { errors: ["That isn't on his list any more."] });
  } else if (!(WORK_STAGES as readonly unknown[]).includes(body.stage)) return json(400, { errors: [`stage: ${WORK_STAGES.join(", ")}.`] });
  else {
    const name = typeof body.name === "string" ? body.name.trim().slice(0, 100) : null;
    ({ busy } = await noteWork(d.db, { id: body.id, stage: body.stage as WorkStage, by, name: name && !lint(name, "speech").length ? name : null }));
  }
  return json(200, { ok: true, busy });
}

/** POST { takes: [{ clip, moments: [{ from, to, title, why, said }] }] }: parts of his long talks that could stand alone. He decides. */
export async function editorMoments(d: EditorDeps, req: Request): Promise<Response> {
  const body = await readBody(req);
  const lint = cloudLint(d.blocklist);
  const r = await saveMoments(d.db, body?.takes, (t) => lint(t, "speech"));
  return r.ok ? json(200, r) : json(422, { errors: r.errors });
}

/** GET ?id=: what an earlier session heard in a clip, with word times. `phrases` null = nobody has listened to it yet. */
export async function editorWords(d: EditorDeps, url: string): Promise<Response> {
  const id = new URL(url, "http://local").searchParams.get("id") ?? "";
  if (!(await cloudFileKey(d.db, "clip", id))) return json(404, { error: "No such clip, or it can't be used." });
  return json(200, { phrases: await getHeard(d.db, id) });
}
/** POST { id, phrases }: keeps it for the next session, which runs on another machine. */
export async function editorSaveWords(d: EditorDeps, req: Request): Promise<Response> {
  const body = await readBody(req, WORDS_BODY_MAX);
  const phrases = asHeard(body?.phrases);
  if (!phrases) return json(400, { errors: ["Send { id, phrases: [{ s, e, w: [[word, start, end]] }] }."] });
  const id = String(body!.id ?? "");
  if (!(await cloudFileKey(d.db, "clip", id))) return json(404, { errors: ["No such clip, or it can't be used."] });
  return (await saveHeard(d.db, id, phrases)) ? json(200, { ok: true }) : json(404, { errors: ["No such clip."] });
}

/** The last uploads and what the phone did meanwhile: for finding out why one didn't work. */
export async function editorUploads(d: EditorDeps): Promise<Response> {
  const { rows } = await d.db.query(
    `select u.original_name, u.size_bytes, u.status, u.error, u.created_at, u.finished_at, exists (select 1 from auto_edits a where a.upload_id = u.id) as claude
       from uploads u order by u.created_at desc limit 20`,
  );
  return json(200, {
    uploads: (rows as Array<Record<string, any>>).map((u) => ({
      name: u.original_name,
      bytes: Number(u.size_bytes),
      status: u.status,
      error: u.error,
      startedAt: new Date(u.created_at).toISOString(),
      minutes: u.finished_at ? Math.round((new Date(u.finished_at).getTime() - new Date(u.created_at).getTime()) / 6000) / 10 : null,
      claude: u.claude,
    })),
    diary: await readDiary(d.db),
  });
}

export async function editorSounds(d: EditorDeps): Promise<Response> {
  return json(200, { sounds: await listCloudSounds(d.db) });
}

/** POST ?name=&title=&use=, body = the file: a sound cut from one he sent. New ones only; he can rename, re-sort or archive it. */
export async function editorAddSound(d: EditorDeps, req: Request): Promise<Response> {
  const title = new URL(req.url, "http://local").searchParams.get("title") ?? "";
  const bad = title ? cloudLint(d.blocklist)(title, "speech") : [];
  if (bad.length) return json(422, { error: bad.join(" ") });
  return handleSoundUpload({ db: d.db as SoundsDb, put: d.put ?? null, log: d.log, session: true }, req);
}

/** A one-hour download link for one clip, example or sound the session may see. */
export async function editorFile(d: EditorDeps, url: string): Promise<Response> {
  const q = new URL(url, "http://local").searchParams;
  const kind = q.get("kind") === "sound" ? "sound" : "clip";
  if (!d.signGet) return json(503, { error: "Storage (R2) isn't set up on the server." });
  const key = await cloudFileKey(d.db, kind, q.get("id") ?? "");
  if (!key) return json(404, { error: "No such file, or it can't be used." });
  return json(200, { url: await d.signGet(key, FILE_TTL_S), ttlS: FILE_TTL_S, ext: key.split(".").pop() ?? "mp4" });
}

/** POST { template, videoType, edl, caption, title, note?, redoId? | askId?, sizeBytes }: checked; with checkOnly nothing is stored. */
export async function editorHandIn(d: EditorDeps, req: Request): Promise<Response> {
  const body = await readBody(req);
  if (!body) return json(400, { errors: ["Send the edit as JSON."] });
  const r = await checkCloudHandIn(d.db, body as CloudEditInput, cloudLint(d.blocklist));
  if (!r.ok) return json(422, { errors: r.errors });
  if (body.checkOnly === true) return json(200, { ok: true, warnings: r.warnings });
  const size = body.sizeBytes;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1 || size > EDIT_MAX_BYTES) return json(400, { errors: ["sizeBytes: the size of the finished video, up to 400 MB."] });
  if (!d.direct) return json(503, { errors: ["Storage (R2) isn't set up on the server."] });
  const up = await startUpload(d.db, d.storage, { name: `claude-${r.edit.template}.mp4`, size, type: "video/mp4", role: "final", videoType: r.edit.videoType }, d.log, d.direct);
  if (!up.ok) return json(503, { errors: [up.error] });
  let opened: Awaited<ReturnType<typeof openCloudEdit>>;
  try {
    opened = await openCloudEdit(d.db, r.edit, up.uploadId);
  } catch (err) {
    await abortUpload(d.db, d.storage, up.uploadId, d.log).catch(() => {});
    throw err;
  }
  if (!opened.ok) {
    await abortUpload(d.db, d.storage, up.uploadId, d.log);
    return json(409, { errors: [opened.error] });
  }
  return json(200, { ok: true, id: opened.id, partSize: up.partSize, warnings: r.warnings });
}

export async function editorEditStatus(d: EditorDeps, id: string): Promise<Response> {
  const [v, plan] = [await cloudEditStatus(d.db, id), await cloudPlan(d.db, id)];
  return v ? json(200, { ...v, plan }) : json(404, { error: "No such edit." });
}

const openUpload = async (d: EditorDeps, id: string) => (isUuid(id) ? cloudUploadId(d.db, id) : null);
const GONE = () => json(404, { error: "No such open edit." });

export async function editorSign(d: EditorDeps, id: string, req: Request): Promise<Response> {
  const up = await openUpload(d, id);
  if (!up) return GONE();
  const body = await readBody(req);
  const r = await signParts(d.db, d.direct, up, Array.isArray(body?.parts) ? body.parts : [], d.log);
  return r.ok ? json(200, { urls: r.urls, ttlS: r.ttlS }) : json(r.status, { error: r.error });
}

export async function editorComplete(d: EditorDeps, id: string): Promise<Response> {
  const up = await openUpload(d, id);
  if (!up) return GONE();
  const r = await completeUpload(d.db, d.storage, up, d.log, d.direct);
  return r.ok ? json(200, { status: r.status }) : json(r.status, { error: r.error });
}

/** The session gives up on its own unfinished hand-in. Never touches a video that is already filed. */
export async function editorCancel(d: EditorDeps, id: string): Promise<Response> {
  const up = await openUpload(d, id);
  if (!up) return GONE();
  const r = await abortUpload(d.db, d.storage, up, d.log);
  if (!r.ok) return json(r.status, { error: r.error });
  await failCloudEdit(d.db, up, "Claude cancelled this hand-in.");
  return json(200, { status: "cancelled" });
}
