/**
 * Auto-edit, the db side the web's server actions and the worker share (F27; interfaces in
 * docs/design/F27-interfaces.md). Every function takes a AutoEditDb (a pg Pool or client). No node:* imports, so
 * the web may deep-import `@autopilot/media/src/auto-edit-store.js`.
 *
 * Nothing here schedules, approves or publishes: requests are queued for the worker's auto-edit job, whose results
 * land in lifecycle 'review'. Approve & schedule stays the existing path (applyCreatorLifecycle 'approve' + the
 * calendar), Discard archives the result (its sources go back to the pool), Redo asks for a new seed.
 */
import { parseEdl, type Edl } from "./edl.js";
import {
  applyStyleChanges,
  editorRulesKey,
  interpretationSummary,
  mergeRules,
  parseEditorRules,
  parseFeedbackInput,
  removeRule,
  rulesOrDefault,
  rulesSentences,
  styleToRemember,
  type EditorRules,
  type FeedbackContext,
  type FeedbackInterpretation,
} from "./feedback.js";
import { autoPickRequests, groupSessions, isAutoEditSource, loadAutoEditPool, templateSourceLifecycles, type AutoPickRequest, type PoolClip, type AutoEditDb } from "./sessions.js";
import { isStyleType, parseStyle, styleDiff, styleKey, styleOrDefault, type EditStyle, type StyleChange, type StyleType } from "./style.js";
import type { StyleMeasurement } from "./style-learn.js";
import {
  AUTO_EDIT_DAILY_KEY,
  AutoEditDailySchema,
  autoEditDailyOrDefault,
  GYM_SPLIT_KEY,
  gymSplitOrEmpty,
  isEditTemplate,
  isGymTemplate,
  parseGymSplit,
  parseTemplateOptions,
  TEMPLATE_LABELS,
  templateKey,
  templateOptionsOrDefault,
  type AutoEditDaily,
  type EditTemplate,
  type GymSplit,
  type GymTemplate,
  type TemplateOptions,
} from "./template-settings.js";
import { captionTemplateFor, type TemplateInfo } from "./templates.js";
import { loadPoolFacts, templatePickRequests, type TemplatePickDay, type TemplatePickExercise } from "./templates-pick.js";
import type { CaptionTemplateContext } from "@autopilot/core";

export type { AutoEditDb } from "./sessions.js";
// F31: the chips, rules and sentences, for the web (which may only deep-import this file and style.ts).
export * from "./feedback.js";
// F33: template ids, options, the split and the daily defaults (zod + core only), for the web.
export * from "./template-settings.js";
export type { TemplateInfo, TemplateDayInfo, TemplateExerciseInfo } from "./templates.js";
export type { TemplatePickDay, TemplatePickExercise } from "./templates-pick.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (s: unknown): s is string => typeof s === "string" && UUID.test(s);
const posterUrl = (id: string) => `/app/media/poster/${encodeURIComponent(id)}`;
const clipUrl = (id: string) => `/app/media/clip/${encodeURIComponent(id)}`;
const iso = (v: unknown): string | null => (v == null ? null : new Date(v as string).toISOString());
const fileName = (p: unknown) => (typeof p === "string" ? p.split(/[\\/]/).pop() || null : null);

/** Most source clips one request may name (the EDL's piece limit). */
export const AUTO_EDIT_MAX_SOURCES = 40;
export const AUTO_EDIT_MIN_QUEUE_KEY = "auto_edit_min_queue";
export const AUTO_EDIT_MIN_QUEUE_DEFAULT = 4;
export const AUTO_EDIT_MIN_QUEUE_MAX = 20;
/** Auto-pick asks for at most this many edits per tap. */
export const AUTO_PICK_LIMIT = 5;
export type AutoEditOrigin = "manual" | "auto-pick" | "top-up" | "redo" | "preview";
export type AutoEditStatus = "queued" | "running" | "done" | "failed";

async function readSetting(db: AutoEditDb, key: string): Promise<unknown> {
  const { rows } = await db.query("select value from settings where key = $1", [key]);
  return rows[0]?.value;
}
async function writeSetting(db: AutoEditDb, key: string, value: unknown): Promise<void> {
  await db.query(
    `insert into settings (key, value, updated_at) values ($1, $2::jsonb, now())
     on conflict (key) do update set value = excluded.value, updated_at = now()`,
    [key, JSON.stringify(value)],
  );
}

/** A random 31-bit seed (not security-relevant: it only varies the edit). */
export const newSeed = (rng: () => number = Math.random): number => 1 + Math.floor(rng() * 2_147_483_646);

// ---------- Styles ----------

/** The saved style for a type, else the default. */
export async function getStyle(db: AutoEditDb, type: StyleType): Promise<EditStyle> {
  return styleOrDefault(type, await readSetting(db, styleKey(type)));
}

/** Both types' styles (the Styles page). */
export async function getStyles(db: AutoEditDb): Promise<Record<StyleType, EditStyle>> {
  return { workout: await getStyle(db, "workout"), physique: await getStyle(db, "physique") };
}

export type StyleSaveResult = { ok: true; style: EditStyle; changes: StyleChange[] } | { ok: false; error: string };

/** Validates (bounds, a sound that exists) and saves style.<type>. */
export async function setStyle(db: AutoEditDb, type: StyleType, raw: unknown): Promise<StyleSaveResult> {
  if (!isStyleType(type)) return { ok: false, error: "Pick Workout or Physique." };
  const p = parseStyle(raw);
  if (!p.ok) return p;
  if (p.style.type !== type) return { ok: false, error: "This style belongs to the other video type." };
  if (p.style.music.mode === "library" && p.style.music.soundId) {
    const s = await db.query("select 1 from sounds where id = $1 and archived_at is null", [p.style.music.soundId]);
    if (!s.rows.length) return { ok: false, error: "That sound isn't in Sounds any more. Pick another one." };
  }
  const before = await getStyle(db, type);
  await writeSetting(db, styleKey(type), p.style);
  return { ok: true, style: p.style, changes: styleDiff(before, p.style) };
}

/** `auto_edit_min_queue` (the daily top-up target; 0 = off). */
export async function getAutoEditMinQueue(db: AutoEditDb): Promise<number> {
  const v = Number(await readSetting(db, AUTO_EDIT_MIN_QUEUE_KEY));
  return Number.isInteger(v) && v >= 0 ? Math.min(v, AUTO_EDIT_MIN_QUEUE_MAX) : AUTO_EDIT_MIN_QUEUE_DEFAULT;
}

export async function setAutoEditMinQueue(db: AutoEditDb, n: number): Promise<{ ok: true; value: number } | { ok: false; error: string }> {
  if (!Number.isInteger(n) || n < 0 || n > AUTO_EDIT_MIN_QUEUE_MAX) return { ok: false, error: `Pick a whole number from 0 (off) to ${AUTO_EDIT_MIN_QUEUE_MAX}.` };
  await writeSetting(db, AUTO_EDIT_MIN_QUEUE_KEY, n);
  return { ok: true, value: n };
}

// ---------- Requests ----------

export interface QueueAutoEditInput {
  videoType: StyleType;
  sourceIds: string[];
  origin?: AutoEditOrigin;
  seed?: number;
  /** Redo: the auto edit this one replaces. */
  replaces?: string | null;
  /** Default: the saved style for the type. */
  style?: EditStyle;
  /** F31: the editor rules for this request. Default: the type's saved rules (settings editor_rules.<type>). */
  rules?: EditorRules;
  /** F31 Redo with feedback: the creator's words and how they were read. */
  feedback?: string | null;
  feedbackParsed?: unknown;
  /** F33: the template (default the F27 beat montage). Templates are made as Workout edits. */
  template?: EditTemplate;
  /** F33: the template's options for this request. Default: the saved ones (settings template.<id>). */
  templateOptions?: TemplateOptions;
}

export type QueueResult = { ok: true; id: string; existing: boolean } | { ok: false; error: string };

/**
 * Queues one auto edit ("Pick clips" → Make an edit, Preview with my clips, auto-pick, Redo). Sources must pass
 * isAutoEditSource: unsorted (new) raw takes, or unsorted finished clips typed Workout/Physique; never a clip filed
 * ready, scheduled, posted, used or archived. A second tap with the same clips while the first is still waiting
 * returns the waiting one.
 */
export async function queueAutoEdit(db: AutoEditDb, input: QueueAutoEditInput): Promise<QueueResult> {
  const template: EditTemplate = input.template ?? "montage";
  if (!isEditTemplate(template)) return { ok: false, error: "Pick a template from the list." };
  if (isGymTemplate(template) && input.videoType !== "workout") return { ok: false, error: `${TEMPLATE_LABELS[template]} edits are made from Workout clips.` };
  if (!isStyleType(input.videoType)) return { ok: false, error: "Auto edits are for Workout and Physique videos." };
  const ids = [...new Set((input.sourceIds ?? []).map((s) => String(s).toLowerCase()))];
  if (!ids.length) return { ok: false, error: "Pick at least one clip." };
  if (ids.length > AUTO_EDIT_MAX_SOURCES) return { ok: false, error: `Pick at most ${AUTO_EDIT_MAX_SOURCES} clips.` };
  if (!ids.every(isUuid)) return { ok: false, error: "One of those isn't a library clip." };
  const { rows } = await db.query(`select id, role, lifecycle, status, r2_key, example_for, video_type from media where id = any($1::uuid[])`, [ids]);
  const byId = new Map((rows as Array<Record<string, unknown>>).map((r) => [String(r.id), r]));
  for (const id of ids) {
    const r = byId.get(id);
    if (!r || r.status === "archived" || !r.r2_key) return { ok: false, error: "A clip you picked isn't in the library any more." };
    if (r.example_for) return { ok: false, error: "A clip you picked is a style example, not your footage." };
    if (r.lifecycle === "ready") return { ok: false, error: "A clip you picked is filed Ready to post (a finished video), so it isn't used as footage." };
    if (!templateSourceLifecycles(template).includes(String(r.lifecycle))) return { ok: false, error: `A clip you picked is ${String(r.lifecycle)}, so it can't be edited again.` };
    if (r.video_type === "yap" || r.video_type === "trading") return { ok: false, error: `A clip you picked is typed ${r.video_type === "yap" ? "Yap" : "Trading"}, not gym footage.` };
    if (!isAutoEditSource({ role: r.role, lifecycle: r.lifecycle, videoType: r.video_type }, template))
      return { ok: false, error: "A clip you picked is a finished video without a Workout or Physique type. Set its type in Sort your library first." };
  }
  const same = await db.query(
    `select id from auto_edits where status in ('queued','running') and video_type = $1
        and source_ids @> $2::uuid[] and source_ids <@ $2::uuid[] and replaces is not distinct from $3::uuid and template = $4
      order by requested_at limit 1`,
    [input.videoType, ids, input.replaces ?? null, template],
  );
  if (same.rows[0]) return { ok: true, id: String(same.rows[0].id), existing: true };
  let style: EditStyle;
  if (input.style) {
    const p = parseStyle(input.style);
    if (!p.ok) return p;
    if (p.style.type !== input.videoType) return { ok: false, error: "This style belongs to the other video type." };
    style = p.style;
  } else style = await getStyle(db, input.videoType);
  const seed = Number.isInteger(input.seed) && input.seed! > 0 ? input.seed! : newSeed();
  let rules: EditorRules;
  if (input.rules) {
    const r = parseEditorRules(input.rules);
    if (!r.ok) return r;
    rules = r.rules;
  } else rules = await getEditorRules(db, input.videoType);
  const feedback = typeof input.feedback === "string" && input.feedback.trim() ? input.feedback.trim().slice(0, 500) : null;
  let options: TemplateOptions | null = null;
  if (isGymTemplate(template)) {
    if (input.templateOptions) {
      const o = parseTemplateOptions(template, input.templateOptions);
      if (!o.ok) return o;
      options = o.options;
    } else options = await getTemplateOptions(db, template);
  }
  const ins = await db.query(
    `insert into auto_edits (video_type, source_ids, style, seed, origin, replaces, rules, feedback, feedback_parsed, template, template_options)
     values ($1, $2::uuid[], $3::jsonb, $4, $5, $6, $7::jsonb, $8, $9::jsonb, $10, $11::jsonb) returning id`,
    [
      input.videoType,
      ids,
      JSON.stringify(style),
      seed,
      input.origin ?? "manual",
      input.replaces ?? null,
      JSON.stringify(rules),
      feedback,
      input.feedbackParsed == null ? null : JSON.stringify(input.feedbackParsed),
      template,
      options ? JSON.stringify(options) : null,
    ],
  );
  return { ok: true, id: String(ins.rows[0].id), existing: false };
}

export interface AutoPickPreviewClip {
  mediaId: string;
  name: string | null;
  durationS: number | null;
  posterUrl: string | null;
}

export interface AutoPickPreview {
  sessionKey: string;
  /** Creator-local day (YYYY-MM-DD) of the session's first clip. */
  day: string;
  folder: string | null;
  videoType: StyleType;
  clips: AutoPickPreviewClip[];
  /** F33: the template (montage for the F27 auto-pick). */
  template: EditTemplate;
  /** F33: the title it would carry ("Push Day", "My 4-Day Workout Split"); null for a gym edit or a montage. */
  title?: string | null;
  /** F33 day breakdown (and gym edit when known): the exercises and the labels they would get. */
  exercises?: TemplatePickExercise[];
  /** F33 split breakdown: the training days it would use, in order. */
  days?: TemplatePickDay[];
}

export interface AutoPickOptions {
  timeZone?: string;
  limit?: number;
  onlyIds?: string[];
  /** F33: which template (default the F27 beat montage). */
  template?: EditTemplate;
  /** F33: "now" for the split's last 10 days (tests). */
  now?: Date;
  /** F33: clips another request of the same run already took (the top-up). */
  exclude?: ReadonlySet<string>;
}

/** Template-aware requests (F33): from the template's pool, its cached understanding and the creator's split. */
async function templateRequests(db: AutoEditDb, template: GymTemplate, opts: AutoPickOptions) {
  const pool = await loadAutoEditPool(db, { onlyIds: opts.onlyIds, template });
  const sessions = groupSessions(pool, { timeZone: opts.timeZone });
  const rules = await getEditorRules(db, "workout");
  const facts = await loadPoolFacts(db, pool, { minRepWindowS: rules.minRepWindowS });
  const split = await getGymSplit(db);
  const limit = template === "gym-edit" ? (opts.limit ?? AUTO_PICK_LIMIT) : Math.min(1, opts.limit ?? 1);
  const r = templatePickRequests(template, sessions, facts, { limit, now: opts.now, split, exclude: opts.exclude, timeZone: opts.timeZone });
  return { pool, r };
}

/**
 * What auto-pick would make right now (the "Make edits" sheet). `timeZone` = TZ_CREATOR (session days); `onlyIds`
 * narrows the pool (tests). F33 `template`: a day breakdown shows the session and its exercises with their labels, a
 * split breakdown the training days, a gym edit the clips; `reason` says why nothing would be made.
 */
export async function previewAutoPick(db: AutoEditDb, opts: AutoPickOptions = {}): Promise<{ poolSize: number; edits: AutoPickPreview[]; reason?: string | null }> {
  const template = opts.template ?? "montage";
  if (isGymTemplate(template)) {
    const { pool, r } = await templateRequests(db, template, opts);
    const byId = new Map<string, PoolClip>(pool.map((c) => [c.mediaId, c]));
    return {
      poolSize: pool.length,
      reason: r.reason,
      edits: r.requests.map((q) => ({
        sessionKey: q.sessionKey,
        day: q.day,
        folder: q.folder,
        videoType: "workout",
        template,
        title: q.title,
        ...(q.exercises ? { exercises: q.exercises } : {}),
        ...(q.days ? { days: q.days } : {}),
        clips: q.sourceIds.map((id) => {
          const c = byId.get(id)!;
          return { mediaId: id, name: c.name, durationS: c.durationS, posterUrl: c.posterKey ? posterUrl(id) : null };
        }),
      })),
    };
  }
  const pool = await loadAutoEditPool(db, { onlyIds: opts.onlyIds });
  const sessions = groupSessions(pool, { timeZone: opts.timeZone });
  const workout = await getStyle(db, "workout");
  const reqs = autoPickRequests(sessions, { workoutMaxClips: workout.maxClips, limit: opts.limit ?? AUTO_PICK_LIMIT });
  const byId = new Map<string, PoolClip>(pool.map((c) => [c.mediaId, c]));
  const bySession = new Map(sessions.map((s) => [s.key, s]));
  return {
    poolSize: pool.length,
    edits: reqs.map((r) => {
      const s = bySession.get(r.sessionKey)!;
      return {
        sessionKey: r.sessionKey,
        day: s.day,
        folder: s.folder,
        videoType: r.videoType,
        template: "montage" as const,
        clips: r.sourceIds.map((id) => {
          const c = byId.get(id)!;
          return { mediaId: id, name: c.name, durationS: c.durationS, posterUrl: c.posterKey ? posterUrl(id) : null };
        }),
      };
    }),
  };
}

/**
 * Auto-pick, queued now: one edit per session (see sessions.ts) for the montage; F33 templates: the day breakdown of
 * the latest session with 5+ exercises, the split breakdown of the last 10 days, or the best single clips as gym
 * edits. Returns what was queued (each with its template) and, when nothing fit, `reason`.
 */
export async function queueAutoPick(
  db: AutoEditDb,
  opts: AutoPickOptions & { origin?: AutoEditOrigin } = {},
): Promise<{ queued: Array<AutoPickRequest & { id: string; template: EditTemplate; likelyUsed?: string[] }>; errors: string[]; reason?: string | null }> {
  const template = opts.template ?? "montage";
  if (isGymTemplate(template)) {
    const { r } = await templateRequests(db, template, opts);
    const queued: Array<AutoPickRequest & { id: string; template: EditTemplate; likelyUsed?: string[] }> = [];
    const errors: string[] = [];
    for (const q of r.requests) {
      const res = await queueAutoEdit(db, { videoType: "workout", sourceIds: q.sourceIds, origin: opts.origin ?? "auto-pick", template });
      if (res.ok) queued.push({ videoType: "workout", sourceIds: q.sourceIds, sessionKey: q.sessionKey, id: res.id, template, likelyUsed: q.likelyUsed });
      else errors.push(res.error);
    }
    return { queued, errors, reason: r.reason };
  }
  const pool = await loadAutoEditPool(db, { onlyIds: opts.onlyIds });
  const workout = await getStyle(db, "workout");
  const reqs = autoPickRequests(groupSessions(pool, { timeZone: opts.timeZone }), { workoutMaxClips: workout.maxClips, limit: opts.limit ?? AUTO_PICK_LIMIT });
  const queued: Array<AutoPickRequest & { id: string; template: EditTemplate }> = [];
  const errors: string[] = [];
  for (const r of reqs) {
    const q = await queueAutoEdit(db, { videoType: r.videoType, sourceIds: r.sourceIds, origin: opts.origin ?? "auto-pick" });
    if (q.ok) queued.push({ ...r, id: q.id, template: "montage" });
    else errors.push(q.error);
  }
  return { queued, errors };
}

// ---------- Review ----------

export interface ReviewItem {
  mediaId: string;
  /** null = a review video that isn't an auto edit. */
  autoEditId: string | null;
  videoType: string | null;
  durationS: number | null;
  posterUrl: string | null;
  /** Range-capable player URL. */
  clipUrl: string;
  /** The hook text on the video (for the caption composer), if any. */
  hook: string | null;
  musicMode: EditStyle["music"]["mode"] | null;
  /** Music mode in-app: TikTok goes to the inbox as a draft so the creator adds a sound in TikTok. */
  tiktokAsDraft: boolean;
  soundId: string | null;
  sourceIds: string[];
  /** The EDL (Edit in Studio opens it). */
  edl: Edl | null;
  createdAt: string;
  /** A Redo of this edit is queued or rendering. */
  redoPending: boolean;
  /** F31: the creator's words this edit was redone with (null = none). */
  feedback: string | null;
  /** F33: the template it was made with ("montage" for F27 edits and non-auto videos). */
  template: EditTemplate;
  /** F33: its plain name for the card ("Day breakdown"). */
  templateLabel: string;
  /** F33: what the template made (title, days, exercises and labels); null for a montage. */
  templateInfo: TemplateInfo | null;
  /** F33: pass to composeTemplateCaption / composeCaption as `template` (null = the usual hook captions). */
  captionTemplate: CaptionTemplateContext | null;
}

const REVIEW_SQL = `select m.id, m.video_type, m.duration_s, m.poster_key, coalesce(m.lifecycle_at, m.created_at) as at,
       a.id as auto_edit_id, a.source_ids, a.style, a.feedback, a.template, a.template_options, a.template_info, e.params as edl,
       exists (select 1 from auto_edits x where a.id is not null and x.replaces = a.id and x.status in ('queued','running')) as redo_pending
  from media m
  left join lateral (select a.* from auto_edits a where a.result_media_id = m.id order by a.finished_at desc nulls last, a.requested_at desc limit 1) a on true
  left join lateral (select e.params from media_edits e where e.result_media_id = m.id order by e.requested_at desc limit 1) e on true
 where m.lifecycle = 'review' and m.role = 'final' and m.status <> 'archived'`;

/** Every video waiting in Review, newest first. */
export async function listReviewItems(db: AutoEditDb, opts: { limit?: number; mediaIds?: string[] } = {}): Promise<ReviewItem[]> {
  const only = opts.mediaIds?.filter(isUuid) ?? null;
  const { rows } = await db.query(`${REVIEW_SQL} and ($2::uuid[] is null or m.id = any($2::uuid[])) order by at desc, m.id desc limit $1`, [
    Math.max(1, Math.min(200, opts.limit ?? 50)),
    only,
  ]);
  return (rows as Array<Record<string, unknown>>).map((r) => {
    const id = String(r.id);
    const parsed = r.edl == null ? null : parseEdl(r.edl);
    const edl = parsed?.ok ? parsed.edl : null;
    const style = r.style ? parseStyle(r.style) : null;
    const template: EditTemplate = isEditTemplate(r.template) ? r.template : "montage";
    const options = isGymTemplate(template) ? templateOptionsOrDefault(template, r.template_options) : null;
    const musicMode = options ? options.music.mode : style?.ok ? style.style.music.mode : null;
    const info = options && r.template_info && typeof r.template_info === "object" ? (r.template_info as TemplateInfo) : null;
    const d = Number(r.duration_s);
    return {
      mediaId: id,
      autoEditId: r.auto_edit_id ? String(r.auto_edit_id) : null,
      videoType: typeof r.video_type === "string" ? r.video_type : null,
      durationS: Number.isFinite(d) && d > 0 ? d : null,
      posterUrl: r.poster_key ? posterUrl(id) : null,
      clipUrl: clipUrl(id),
      hook: edl?.texts[0]?.text ?? null,
      musicMode,
      // F33 templates: TikTok goes to the inbox (a trending sound added there) unless the creator turned that off.
      tiktokAsDraft: musicMode === "in-app" || (options?.tiktokDraft ?? false),
      soundId: edl?.sound?.soundId ?? null,
      sourceIds: Array.isArray(r.source_ids) ? (r.source_ids as unknown[]).map(String) : [],
      edl,
      createdAt: iso(r.at)!,
      redoPending: r.redo_pending === true,
      feedback: typeof r.feedback === "string" && r.feedback ? r.feedback : null,
      template,
      templateLabel: TEMPLATE_LABELS[template],
      templateInfo: info,
      captionTemplate: captionTemplateFor(info),
    };
  });
}

/** The Review nav badge. */
export async function countReviewItems(db: AutoEditDb): Promise<number> {
  const { rows } = await db.query(`select count(*)::int as n from media m where m.lifecycle = 'review' and m.role = 'final' and m.status <> 'archived'`);
  return Number(rows[0]?.n ?? 0);
}

export interface AutoEditJob {
  id: string;
  videoType: StyleType;
  status: AutoEditStatus;
  origin: string;
  error: string | null;
  resultMediaId: string | null;
  sourceCount: number;
  replaces: string | null;
  requestedAt: string;
  finishedAt: string | null;
  /** F33: the template. */
  template: EditTemplate;
}

const jobFromRow = (r: Record<string, unknown>): AutoEditJob => ({
  id: String(r.id),
  videoType: r.video_type as StyleType,
  status: r.status as AutoEditStatus,
  origin: String(r.origin),
  error: typeof r.error === "string" ? r.error : null,
  resultMediaId: r.result_media_id ? String(r.result_media_id) : null,
  sourceCount: Array.isArray(r.source_ids) ? r.source_ids.length : 0,
  replaces: r.replaces ? String(r.replaces) : null,
  requestedAt: iso(r.requested_at)!,
  finishedAt: iso(r.finished_at),
  template: isEditTemplate(r.template) ? r.template : "montage",
});

/** Edits being made (queued/running) and the ones that failed in the last day ("Making 2 edits…", errors). */
export async function listAutoEditJobs(db: AutoEditDb, opts: { failedSinceHours?: number } = {}): Promise<AutoEditJob[]> {
  const { rows } = await db.query(
    `select * from auto_edits where status in ('queued','running') or (status = 'failed' and finished_at > now() - make_interval(hours => $1::int))
      order by requested_at desc limit 50`,
    [opts.failedSinceHours ?? 24],
  );
  return (rows as Array<Record<string, unknown>>).map(jobFromRow);
}

/** Status of specific requests (polling after a tap). */
export async function autoEditStatus(db: AutoEditDb, ids: string[]): Promise<AutoEditJob[]> {
  const only = ids.filter(isUuid).slice(0, 50);
  if (!only.length) return [];
  const { rows } = await db.query(`select * from auto_edits where id = any($1::uuid[])`, [only]);
  return (rows as Array<Record<string, unknown>>).map(jobFromRow);
}

/**
 * Redo: same sources, the current style, a new seed. The old video stays in Review until the new one is ready.
 * F33: a template edit stays the same template (with the template's current options).
 */
export async function redoAutoEdit(db: AutoEditDb, mediaId: string, rng: () => number = Math.random): Promise<QueueResult> {
  if (!isUuid(mediaId)) return { ok: false, error: "That video isn't in Review." };
  const { rows } = await db.query(
    `select a.id, a.video_type, a.source_ids, a.seed, a.template, m.lifecycle from auto_edits a join media m on m.id = a.result_media_id
      where a.result_media_id = $1 and a.status = 'done' order by a.finished_at desc nulls last limit 1`,
    [mediaId],
  );
  const a = rows[0] as { id: string; video_type: StyleType; source_ids: string[]; seed: number; lifecycle: string; template: unknown } | undefined;
  if (!a) return { ok: false, error: "Only auto edits can be redone. Open it in Studio instead." };
  if (a.lifecycle !== "review") return { ok: false, error: `This video is ${a.lifecycle} now, so it can't be redone.` };
  const pending = await db.query(`select id from auto_edits where replaces = $1 and status in ('queued','running') order by requested_at limit 1`, [a.id]);
  if (pending.rows[0]) return { ok: true, id: String(pending.rows[0].id), existing: true };
  let seed = newSeed(rng);
  if (seed === Number(a.seed)) seed = (seed % 2_147_483_646) + 1;
  // The sources are held by the edit being redone, so check them as a redo (they may be new or ready only).
  return queueAutoEdit(db, { videoType: a.video_type, sourceIds: a.source_ids.map(String), origin: "redo", seed, replaces: String(a.id), template: isEditTemplate(a.template) ? a.template : "montage" });
}

/** Discard: the video is archived (never deleted); its sources go back to the pool. */
export async function discardAutoEdit(db: AutoEditDb, mediaId: string, now: Date = new Date()): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!isUuid(mediaId)) return { ok: false, error: "That video isn't in Review." };
  const upd = await db.query(
    `update media set lifecycle = 'archived', lifecycle_at = $2, updated_at = $2
      where id = $1 and role = 'final' and lifecycle in ('review','ready')
        and not exists (select 1 from batch_items bi where bi.media_id = media.id and bi.status in ('draft','approved','queued','publishing','unknown','failed'))
      returning id`,
    [mediaId, now.toISOString()],
  );
  if (upd.rows.length === 1) return { ok: true };
  const cur = await db.query(`select lifecycle from media where id = $1`, [mediaId]);
  if (!cur.rows[0]) return { ok: false, error: "That video isn't in the library." };
  if (cur.rows[0].lifecycle === "archived") return { ok: true };
  return { ok: false, error: `This video is ${String(cur.rows[0].lifecycle)}, so it can't be discarded here.` };
}

// ---------- Editor rules and Redo with feedback (F31) ----------

/** A pg Pool (connect) or an already checked-out client (release). */
type TxDb = AutoEditDb & { connect?: () => Promise<AutoEditDb & { release(): void }>; release?: () => void };

/** Runs `fn` in one transaction (a savepoint when `db` is already a checked-out client). Rolls back and rethrows. */
async function withTx<T>(db: AutoEditDb, fn: (q: AutoEditDb) => Promise<T>): Promise<T> {
  const d = db as TxDb;
  if (typeof d.release === "function" || typeof d.connect !== "function") {
    await db.query("savepoint f31_tx");
    try {
      const r = await fn(db);
      await db.query("release savepoint f31_tx");
      return r;
    } catch (err) {
      await db.query("rollback to savepoint f31_tx").catch(() => {});
      throw err;
    }
  }
  const c = await d.connect();
  try {
    await c.query("begin");
    const r = await fn(c);
    await c.query("commit");
    return r;
  } catch (err) {
    await c.query("rollback").catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

/** The F15 settings audit row (alerts 'settings-change', inserted acknowledged: never open, never pushed). */
async function writeAudit(db: AutoEditDb, message: string): Promise<void> {
  await db.query(`insert into alerts (kind, platform, message, acknowledged_at, pushed_at) values ('settings-change', 'all', $1, now(), now())`, [message.slice(0, 300)]);
}

const TYPE_NAME: Record<StyleType, string> = { workout: "Workout", physique: "Physique" };

/** What the editor has learned for a type (settings editor_rules.<type>), else none. */
export async function getEditorRules(db: AutoEditDb, type: StyleType): Promise<EditorRules> {
  return rulesOrDefault(await readSetting(db, editorRulesKey(type)));
}

/** Saves a type's rules (validated). Writes the settings audit when they changed. */
export async function setEditorRules(db: AutoEditDb, type: StyleType, raw: unknown, audit = "edit rules changed"): Promise<{ ok: true; rules: EditorRules } | { ok: false; error: string }> {
  if (!isStyleType(type)) return { ok: false, error: "Pick Workout or Physique." };
  const p = parseEditorRules(raw);
  if (!p.ok) return p;
  const before = await getEditorRules(db, type);
  if (JSON.stringify(before) === JSON.stringify(p.rules)) return { ok: true, rules: p.rules };
  await writeSetting(db, editorRulesKey(type), p.rules);
  await writeAudit(db, `${TYPE_NAME[type]} ${audit}`);
  return { ok: true, rules: p.rules };
}

/** Styles page: forget one learned rule or note (`key` from rulesSentences). */
export async function removeLearnedRule(db: AutoEditDb, type: StyleType, key: string): Promise<{ ok: true; rules: EditorRules } | { ok: false; error: string }> {
  if (!isStyleType(type)) return { ok: false, error: "Pick Workout or Physique." };
  const cur = await getEditorRules(db, type);
  if (!rulesSentences(cur).some((x) => x.key === key)) return { ok: false, error: "That's already gone. Reload the page." };
  return setEditorRules(db, type, removeRule(cur, key), key.startsWith("note:") ? "editor forgot a note" : "editor forgot a learned rule");
}

/** Styles page: "Reset what it learned" (the rules go back to none; the style itself is untouched). */
export async function resetEditorRules(db: AutoEditDb, type: StyleType): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!isStyleType(type)) return { ok: false, error: "Pick Workout or Physique." };
  const r = await setEditorRules(db, type, {}, "editor's learned rules reset");
  return r.ok ? { ok: true } : r;
}

export type FeedbackContextResult =
  | { ok: true; autoEditId: string; type: StyleType; style: EditStyle; rules: EditorRules; context: FeedbackContext }
  | { ok: false; error: string };

/** What the Redo sheet's interpretation needs to know about a Review video (its type, the saved style and rules, the sounds, its shots). */
export async function feedbackContext(db: AutoEditDb, mediaId: string): Promise<FeedbackContextResult> {
  if (!isUuid(mediaId)) return { ok: false, error: "That video isn't in Review." };
  const { rows } = await db.query(
    `select a.id, a.video_type, m.lifecycle, m.duration_s, e.params as edl
       from auto_edits a join media m on m.id = a.result_media_id
       left join lateral (select e.params from media_edits e where e.result_media_id = m.id order by e.requested_at desc limit 1) e on true
      where a.result_media_id = $1 and a.status = 'done' order by a.finished_at desc nulls last limit 1`,
    [mediaId],
  );
  const a = rows[0] as { id: string; video_type: StyleType; lifecycle: string; duration_s: unknown; edl: unknown } | undefined;
  if (!a) return { ok: false, error: "Only auto edits can be redone. Open it in Studio instead." };
  if (a.lifecycle !== "review") return { ok: false, error: `This video is ${a.lifecycle} now, so it can't be redone.` };
  const parsed = a.edl == null ? null : parseEdl(a.edl);
  const edl = parsed?.ok ? parsed.edl : null;
  const sounds = await db.query(`select id from sounds where archived_at is null order by created_at, id`);
  const d = Number(a.duration_s);
  return {
    ok: true,
    autoEditId: String(a.id),
    type: a.video_type,
    style: await getStyle(db, a.video_type),
    rules: await getEditorRules(db, a.video_type),
    context: {
      soundIds: (sounds.rows as Array<{ id: string }>).map((r) => String(r.id)),
      currentSoundId: edl?.sound?.soundId ?? null,
      durationS: Number.isFinite(d) && d > 0 ? d : null,
      shotSources: edl ? edl.clips.map((c) => c.mediaId) : [],
    },
  };
}

export interface RedoFeedbackInput {
  mediaId: string;
  feedback: string;
  chips: readonly string[];
  /** From interpretFeedback (packages/research feedback-ai.ts); absent = a plain redo with the saved rules. */
  interpretation?: (FeedbackInterpretation & { source?: string }) | null;
  /** "Remember this for future edits": the style changes and rules are saved to the type, with the settings audit. */
  remember: boolean;
  rng?: () => number;
}

export type RedoFeedbackResult =
  | { ok: true; id: string; existing: boolean; remembered: boolean; summary: string[] }
  | { ok: false; error: string };

/**
 * Redo with feedback: the same sources, a new seed, the saved style with the interpreted changes and the saved rules
 * plus the new ones. The feedback is stored with the request. With Remember, the style changes (a song switch on
 * "any of my sounds" excepted) and the rules are saved to the type in the same transaction, with the settings audit;
 * without it they apply to this redo only. The old video stays in Review until the new one is done.
 */
export async function redoWithFeedback(db: AutoEditDb, input: RedoFeedbackInput): Promise<RedoFeedbackResult> {
  if (!isUuid(input.mediaId)) return { ok: false, error: "That video isn't in Review." };
  const fb = parseFeedbackInput({ feedback: input.feedback, chips: input.chips });
  if (!fb.ok) return fb;
  return withTx(db, async (q) => {
    const { rows } = await q.query(
      `select a.id, a.video_type, a.source_ids, a.seed, a.template, m.lifecycle from auto_edits a join media m on m.id = a.result_media_id
        where a.result_media_id = $1 and a.status = 'done' order by a.finished_at desc nulls last limit 1`,
      [input.mediaId],
    );
    const a = rows[0] as { id: string; video_type: StyleType; source_ids: string[]; seed: number; lifecycle: string; template: unknown } | undefined;
    if (!a) return { ok: false as const, error: "Only auto edits can be redone. Open it in Studio instead." };
    if (a.lifecycle !== "review") return { ok: false as const, error: `This video is ${a.lifecycle} now, so it can't be redone.` };
    const pending = await q.query(`select id from auto_edits where replaces = $1 and status in ('queued','running') order by requested_at limit 1`, [a.id]);
    if (pending.rows[0]) return { ok: true as const, id: String(pending.rows[0].id), existing: true, remembered: false, summary: [] };

    const type = a.video_type;
    const savedStyle = await getStyle(q, type);
    const savedRules = await getEditorRules(q, type);
    const interp: FeedbackInterpretation = input.interpretation ?? { styleChanges: {}, rules: {}, note: "" };
    const style = applyStyleChanges(savedStyle, interp.styleChanges ?? {});
    const rules = mergeRules(savedRules, interp.rules ?? {}, interp.note);
    let seed = newSeed(input.rng);
    if (seed === Number(a.seed)) seed = (seed % 2_147_483_646) + 1;
    // F33: a template edit is redone as the same template; "Different song" / "No text" reach its options too.
    const template: EditTemplate = isEditTemplate(a.template) ? a.template : "montage";
    let templateOptions: TemplateOptions | undefined;
    if (isGymTemplate(template)) {
      const saved = await getTemplateOptions(q, template);
      const music = interp.styleChanges?.music;
      templateOptions = { ...saved, ...(music ? { music } : {}), ...(interp.styleChanges?.hookText?.on === false ? { lowerThird: false, subtitle: false } : {}) };
    }
    const queued = await queueAutoEdit(q, {
      videoType: type,
      sourceIds: a.source_ids.map(String),
      origin: "redo",
      seed,
      replaces: String(a.id),
      style,
      rules,
      template,
      templateOptions,
      feedback: fb.feedback || null,
      feedbackParsed: {
        chips: fb.chips,
        styleChanges: interp.styleChanges ?? {},
        rules: interp.rules ?? {},
        note: interp.note ?? "",
        source: input.interpretation?.source ?? "none",
        remember: input.remember,
      },
    });
    if (!queued.ok) return queued;
    const summary = interpretationSummary(savedStyle, savedRules, interp);
    let remembered = false;
    if (input.remember && !queued.existing) {
      const keep = styleToRemember(savedStyle, style);
      const changes = styleDiff(savedStyle, keep);
      if (changes.length) {
        const saved = await setStyle(q, type, keep);
        if (!saved.ok) throw new Error(`remember style: ${saved.error}`);
      }
      const rulesChanged = JSON.stringify(rules) !== JSON.stringify(savedRules);
      if (rulesChanged) await writeSetting(q, editorRulesKey(type), rules);
      if (changes.length || rulesChanged) {
        const what = [...changes.map((c) => c.label.toLowerCase()), ...(rulesChanged ? ["what the editor learned"] : [])].join(", ");
        await writeAudit(q, `${TYPE_NAME[type]} edit style changed by Redo feedback (${what})`.slice(0, 280));
        remembered = true;
      }
    }
    return { ok: true as const, id: queued.id, existing: queued.existing, remembered, summary };
  });
}

// ---------- F33: templates, the split, the daily defaults ----------

/** A template's saved options (settings template.<id>), else its defaults. */
export async function getTemplateOptions(db: AutoEditDb, template: GymTemplate): Promise<TemplateOptions> {
  return templateOptionsOrDefault(template, await readSetting(db, templateKey(template)));
}

/** All three templates' options (the Styles page). */
export async function getAllTemplateOptions(db: AutoEditDb): Promise<Record<GymTemplate, TemplateOptions>> {
  return {
    "split-breakdown": await getTemplateOptions(db, "split-breakdown"),
    "day-breakdown": await getTemplateOptions(db, "day-breakdown"),
    "gym-edit": await getTemplateOptions(db, "gym-edit"),
  };
}

/** Validates (a sound that exists) and saves a template's options, with the settings audit when they changed. */
export async function setTemplateOptions(db: AutoEditDb, template: GymTemplate, raw: unknown): Promise<{ ok: true; options: TemplateOptions } | { ok: false; error: string }> {
  if (!isGymTemplate(template)) return { ok: false, error: "Pick a template from the list." };
  const p = parseTemplateOptions(template, raw);
  if (!p.ok) return p;
  if (p.options.music.mode === "library" && p.options.music.soundId) {
    const s = await db.query("select 1 from sounds where id = $1 and archived_at is null", [p.options.music.soundId]);
    if (!s.rows.length) return { ok: false, error: "That sound isn't in Sounds any more. Pick another one." };
  }
  const before = await getTemplateOptions(db, template);
  if (JSON.stringify(before) === JSON.stringify(p.options)) return { ok: true, options: p.options };
  await writeSetting(db, templateKey(template), p.options);
  await writeAudit(db, `${TEMPLATE_LABELS[template]} settings changed`);
  return { ok: true, options: p.options };
}

/** The creator's split (settings gym_split); { split: [] } = none (day names are inferred). */
export async function getGymSplit(db: AutoEditDb): Promise<GymSplit> {
  return gymSplitOrEmpty(await readSetting(db, GYM_SPLIT_KEY));
}

/**
 * Saves the split ("My split" on Styles), with the settings audit. `placeSafe` is the caption lint's place check
 * (packages/research placeSafe): a day name that names a place is refused (the location boundary).
 */
export async function setGymSplit(db: AutoEditDb, raw: unknown, opts: { placeSafe?: (text: string) => boolean } = {}): Promise<{ ok: true; split: GymSplit } | { ok: false; error: string }> {
  const p = parseGymSplit(raw);
  if (!p.ok) return p;
  const bad = opts.placeSafe ? p.split.split.findIndex((d) => !opts.placeSafe!(d.name)) : -1;
  if (bad >= 0) return { ok: false, error: `Day ${bad + 1}: the name looks like it names a place. Use a training name like “Push” or “Legs”.` };
  const before = await getGymSplit(db);
  if (JSON.stringify(before) === JSON.stringify(p.split)) return { ok: true, split: p.split };
  await writeSetting(db, GYM_SPLIT_KEY, p.split);
  await writeAudit(db, p.split.split.length ? `Training split changed (${p.split.split.length} days)` : "Training split cleared");
  return { ok: true, split: p.split };
}

/** What the daily top-up makes (settings auto_edit_daily), else the F33 defaults. */
export async function getAutoEditDaily(db: AutoEditDb): Promise<AutoEditDaily> {
  return autoEditDailyOrDefault(await readSetting(db, AUTO_EDIT_DAILY_KEY));
}

export async function setAutoEditDaily(db: AutoEditDb, raw: unknown): Promise<{ ok: true; daily: AutoEditDaily } | { ok: false; error: string }> {
  const r = AutoEditDailySchema.safeParse(raw ?? {});
  if (!r.success) return { ok: false, error: "Those top-up settings couldn't be read." };
  const before = await getAutoEditDaily(db);
  if (JSON.stringify(before) === JSON.stringify(r.data)) return { ok: true, daily: r.data };
  await writeSetting(db, AUTO_EDIT_DAILY_KEY, r.data);
  await writeAudit(db, "Daily auto edits changed");
  return { ok: true, daily: r.data };
}

// ---------- Learn from examples ----------

export const styleLearnKey = (type: StyleType) => `style_learn.${type}`;
export const STYLE_LEARN_MAX = 5;

export interface StyleLearnState {
  status: "queued" | "running" | "done" | "failed";
  exampleIds: string[];
  requestedAt: string;
  finishedAt?: string;
  /** The style it would become (clamped), and what changes against the saved one. */
  proposed?: EditStyle;
  changes?: StyleChange[];
  measured?: StyleMeasurement;
  /** One paragraph from Haiku when ANTHROPIC_API_KEY is set (else null). */
  description?: string | null;
  error?: string;
  acceptedAt?: string;
}

/**
 * "Learn from examples": marks 1–5 uploaded finished videos as examples for the type (media.example_for; they
 * never become auto-edit sources) and queues the measurement for the worker.
 */
export async function requestStyleLearn(db: AutoEditDb, type: StyleType, mediaIds: string[], now: Date = new Date()): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!isStyleType(type)) return { ok: false, error: "Pick Workout or Physique." };
  const ids = [...new Set(mediaIds.map((s) => String(s).toLowerCase()))];
  if (ids.length < 1 || ids.length > STYLE_LEARN_MAX) return { ok: false, error: `Pick 1 to ${STYLE_LEARN_MAX} example videos.` };
  if (!ids.every(isUuid)) return { ok: false, error: "One of those isn't a library video." };
  const { rows } = await db.query(`select id from media where id = any($1::uuid[]) and coalesce(r2_key, '') <> '' and role = 'final'`, [ids]);
  if (rows.length !== ids.length) return { ok: false, error: "An example isn't uploaded as a finished video yet. Wait for it to finish, then try again." };
  await db.query(`update media set example_for = $2, updated_at = now() where id = any($1::uuid[]) and example_for is distinct from $2`, [ids, type]);
  const state: StyleLearnState = { status: "queued", exampleIds: ids, requestedAt: now.toISOString() };
  await writeSetting(db, styleLearnKey(type), state);
  return { ok: true };
}

export async function getStyleLearn(db: AutoEditDb, type: StyleType): Promise<StyleLearnState | null> {
  const v = await readSetting(db, styleLearnKey(type));
  return v && typeof v === "object" ? (v as StyleLearnState) : null;
}

/** "Use these": saves the proposal as style.<type>. */
export async function acceptStyleProposal(db: AutoEditDb, type: StyleType, now: Date = new Date()): Promise<StyleSaveResult> {
  const st = await getStyleLearn(db, type);
  if (!st || st.status !== "done" || !st.proposed) return { ok: false, error: "There's no finished suggestion to use yet." };
  const saved = await setStyle(db, type, st.proposed);
  if (saved.ok) await writeSetting(db, styleLearnKey(type), { ...st, acceptedAt: now.toISOString() });
  return saved;
}

/** Worker: claim the oldest queued learn request (atomic; a second worker gets nothing). */
export async function claimStyleLearn(db: AutoEditDb): Promise<{ type: StyleType; state: StyleLearnState } | null> {
  const { rows } = await db.query(
    `update settings set value = jsonb_set(value, '{status}', '"running"'), updated_at = now()
      where key = (select key from settings where key in ('style_learn.workout','style_learn.physique') and value->>'status' = 'queued'
                    order by value->>'requestedAt' limit 1 for update skip locked)
      returning key, value`,
  );
  const r = rows[0] as { key: string; value: StyleLearnState } | undefined;
  if (!r) return null;
  const type = r.key.slice("style_learn.".length);
  return isStyleType(type) ? { type, state: r.value } : null;
}

/** Worker: store the result (only over the run it claimed: a newer request in the meantime wins). */
export async function finishStyleLearn(db: AutoEditDb, type: StyleType, claimed: StyleLearnState, patch: Partial<StyleLearnState>, now: Date = new Date()): Promise<boolean> {
  const next: StyleLearnState = { ...claimed, ...patch, status: patch.status ?? "done", finishedAt: now.toISOString() };
  const { rows } = await db.query(
    `update settings set value = $2::jsonb, updated_at = now() where key = $1 and value->>'status' = 'running' and value->>'requestedAt' = $3 returning key`,
    [styleLearnKey(type), JSON.stringify(next), claimed.requestedAt],
  );
  return rows.length === 1;
}
