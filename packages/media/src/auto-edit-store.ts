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
  isFeedbackChip,
  mergeRules,
  parseEditorRules,
  parseFeedbackInput,
  removeRule,
  rulesOrDefault,
  rulesSentences,
  styleToRemember,
  type EditorRules,
  type FeedbackChipId,
  type FeedbackContext,
  type FeedbackInterpretation,
} from "./feedback.js";
import { autoPickRequests, groupSessions, isAutoEditSource, loadAutoEditPool, localDay, templateSourceLifecycles, type AutoPickRequest, type PoolClip, type AutoEditDb } from "./sessions.js";
import { isStyleType, parseStyle, styleDiff, styleKey, styleOrDefault, type EditStyle, type StyleChange, type StyleType } from "./style.js";
import type { StyleMeasurement } from "./style-learn.js";
import {
  AUTO_EDIT_DAILY_KEY,
  AutoEditDailySchema,
  clampTemplateParams,
  isLearnableTemplate,
  isTalkingType,
  parseTalkingStyle,
  talkingStyleKey,
  talkingStyleOrDefault,
  templateParamsDiff,
  templateParamsKey,
  templateParamsOrDefault,
  type LearnableTemplate,
  type TalkingStyle,
  type TalkingType,
  type TemplateParamsMap,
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
import { dropCloudRedos } from "./cloud-edits.js";
import { captionTemplateFor, SPLIT_BREAKDOWN, type TemplateInfo } from "./templates.js";
import { loadPoolFacts, templatePickRequests, type TemplatePickDay, type TemplatePickExercise } from "./templates-pick.js";
import type { TemplateMeasurement } from "./template-learn.js";
import { REDO_PENDING_SQL, SENT_BACK_SQL, type CaptionTemplateContext } from "@autopilot/core";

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
/** F33: a template's auto-pick looks at the newest N pool clips at most (their motion/vision JSON is read). */
export const TEMPLATE_POOL_MAX = 300;
/** Claude's cloud edits use their own origins (cloud-edits.ts: "cloud", "cloud-redo"). */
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
  /** Workout/physique; F33 talking: yap/trading. */
  videoType: StyleType | TalkingType;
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
  /** F33 talking: the style for this request. Default: the saved one (settings talking_style.<type>). */
  talkingStyle?: TalkingStyle;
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
  const talking = template === "talking";
  if (talking && !isTalkingType(input.videoType)) return { ok: false, error: "Talking edits are made from Yap and Trading takes." };
  if (!talking && isTalkingType(input.videoType)) return { ok: false, error: "Yap and Trading takes are made with the Talking template." };
  if (isGymTemplate(template) && input.videoType !== "workout") return { ok: false, error: `${TEMPLATE_LABELS[template]} edits are made from Workout clips.` };
  if (!talking && !isStyleType(input.videoType)) return { ok: false, error: "Auto edits are for Workout and Physique videos." };
  const ids = [...new Set((input.sourceIds ?? []).map((s) => String(s).toLowerCase()))];
  if (!ids.length) return { ok: false, error: "Pick at least one clip." };
  if (ids.length > AUTO_EDIT_MAX_SOURCES) return { ok: false, error: `Pick at most ${AUTO_EDIT_MAX_SOURCES} clips.` };
  if (!ids.every(isUuid)) return { ok: false, error: "One of those isn't a library clip." };
  const { rows } = await db.query(`select id, role, lifecycle, status, r2_key, example_for, video_type from media where id = any($1::uuid[])`, [ids]);
  const byId = new Map((rows as Array<Record<string, unknown>>).map((r) => [String(r.id), r]));
  for (const id of ids) {
    const r = byId.get(id);
    if (!r || r.status === "archived" || !r.r2_key) return { ok: false, error: "A clip you picked isn't in the library any more." };
    if (r.example_for) return { ok: false, error: "A clip you picked is a style example (another creator's video), never footage." };
    if (r.lifecycle === "ready") return { ok: false, error: "A clip you picked is filed Ready to post (a finished video), so it isn't used as footage." };
    if (!templateSourceLifecycles(template).includes(String(r.lifecycle))) return { ok: false, error: `A clip you picked is ${String(r.lifecycle)}, so it can't be edited again.` };
    if (!talking && (r.video_type === "yap" || r.video_type === "trading")) return { ok: false, error: `A clip you picked is typed ${r.video_type === "yap" ? "Yap" : "Trading"}, not gym footage.` };
    if (talking && r.video_type !== input.videoType) return { ok: false, error: `A clip you picked isn't typed ${input.videoType === "yap" ? "Yap" : "Trading"}. Set its type in Sort your library first.` };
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
  let style: EditStyle | TalkingStyle;
  if (talking) {
    if (input.talkingStyle) {
      const p = parseTalkingStyle(input.talkingStyle);
      if (!p.ok) return p;
      style = p.style;
    } else style = await getTalkingStyle(db, input.videoType as TalkingType);
  } else if (input.style) {
    const p = parseStyle(input.style);
    if (!p.ok) return p;
    if (p.style.type !== input.videoType) return { ok: false, error: "This style belongs to the other video type." };
    style = p.style;
  } else style = await getStyle(db, input.videoType as StyleType);
  const seed = Number.isInteger(input.seed) && input.seed! > 0 ? input.seed! : newSeed();
  let rules: EditorRules;
  if (input.rules) {
    const r = parseEditorRules(input.rules);
    if (!r.ok) return r;
    rules = r.rules;
  } else rules = talking ? rulesOrDefault(null) : await getEditorRules(db, input.videoType as StyleType);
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
  /** F33: the newest pool clips a template looks at (default TEMPLATE_POOL_MAX; tests use less). */
  poolLimit?: number;
}

/** Talking auto-pick (F33): one edit per waiting yap/trading take, newest footage first. */
async function talkingRequests(db: AutoEditDb, opts: AutoPickOptions) {
  const pool = (await loadAutoEditPool(db, { onlyIds: opts.onlyIds, template: "talking", newest: opts.poolLimit ?? TEMPLATE_POOL_MAX })).filter((c) => !opts.exclude?.has(c.mediaId));
  const picks = [...pool].sort((a, b) => Date.parse(b.recordedAt) - Date.parse(a.recordedAt)).slice(0, Math.max(0, opts.limit ?? AUTO_PICK_LIMIT));
  return { pool, picks };
}

/** Template-aware requests (F33): from the template's pool, its cached understanding and the creator's split. */
async function templateRequests(db: AutoEditDb, template: GymTemplate, opts: AutoPickOptions) {
  // Bounded in SQL before the motion/vision JSON is read: a split looks at the last 10 days only, every template at
  // the newest TEMPLATE_POOL_MAX clips at most.
  const now = opts.now ?? new Date();
  const since = template === "split-breakdown" ? new Date(now.getTime() - SPLIT_BREAKDOWN.recentDays * 86_400_000) : null;
  const pool = await loadAutoEditPool(db, { onlyIds: opts.onlyIds, template, since, newest: opts.poolLimit ?? TEMPLATE_POOL_MAX });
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
  if (template === "talking") {
    const { pool, picks } = await talkingRequests(db, opts);
    return {
      poolSize: pool.length,
      reason: picks.length ? null : "No Yap or Trading takes are waiting to be edited.",
      edits: picks.map((c) => ({
        sessionKey: `clip:${c.mediaId}`,
        day: localDay(c.recordedAt, opts.timeZone),
        folder: c.folder,
        videoType: c.videoType as never,
        template,
        title: null,
        clips: [{ mediaId: c.mediaId, name: c.name, durationS: c.durationS, posterUrl: c.posterKey ? posterUrl(c.mediaId) : null }],
      })),
    };
  }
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
  if (template === "talking") {
    const { picks } = await talkingRequests(db, opts);
    const queued: Array<AutoPickRequest & { id: string; template: EditTemplate; likelyUsed?: string[] }> = [];
    const errors: string[] = [];
    for (const c of picks) {
      const res = await queueAutoEdit(db, { videoType: c.videoType as TalkingType, sourceIds: [c.mediaId], origin: opts.origin ?? "auto-pick", template });
      if (res.ok) queued.push({ videoType: c.videoType as never, sourceIds: [c.mediaId], sessionKey: `clip:${c.mediaId}`, id: res.id, template });
      else errors.push(res.error);
    }
    return { queued, errors, reason: picks.length ? null : "No Yap or Trading takes are waiting to be edited." };
  }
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

export interface PendingRedo {
  id: string;
  /** Claude does it in its next session; false = the app is cutting it now. */
  byClaude: boolean;
  /** Claude tried and couldn't hand it in: it tries again next session. */
  failed: boolean;
  /** Claude can't make it: why, for the creator. It isn't tried again until he sends it back anew. */
  cant: string | null;
  /** What the creator said, whole. */
  words: string | null;
  chips: FeedbackChipId[];
  at: string;
}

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
  /** The EDL (what a Redo starts from). */
  edl: Edl | null;
  createdAt: string;
  /** Sent back with Redo, new version not here yet (null = it's the creator's turn). */
  redo: PendingRedo | null;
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
  /** Made by Claude in a cloud session: the caption, YouTube title and one-line reason it came with (null = made by the app). */
  cloud: { caption: string; title: string; note: string | null } | null;
  /** One of several versions of the same video Claude made: `family` groups them, `label` is "A", "B"… (null = the only one). */
  version: { family: string; label: string } | null;
  /** A new try of this posted video (cloud-remake.ts); null = not a remake. */
  remakeOf: string | null;
  /** F33 recency: when its newest source clip was recorded (ISO; null = not an auto edit). Review lists newest footage first. */
  footageAt: string | null;
}

const REVIEW_SQL = `select m.id, m.video_type, m.duration_s, m.poster_key, coalesce(m.lifecycle_at, m.created_at) as at,
       a.id as auto_edit_id, a.source_ids, a.style, a.feedback, a.template, a.template_options, a.template_info, a.origin, a.caption, a.title, a.note, e.params as edl,
       (select max(coalesce(s.captured_at, s.created_at)) from media s where s.id = any(a.source_ids)) as footage_at,
       rd.redo
  from media m
  left join lateral (select a.* from auto_edits a where a.result_media_id = m.id order by a.finished_at desc nulls last, a.requested_at desc limit 1) a on true
  left join lateral (select jsonb_build_object('id', x.id, 'origin', x.origin, 'status', x.status, 'words', coalesce(x.feedback_parsed->>'words', x.feedback), 'chips', x.feedback_parsed->'chips', 'cant', x.feedback_parsed->>'cant', 'at', x.requested_at) as redo
                       from auto_edits x where x.replaces = a.id and ${REDO_PENDING_SQL("x")} order by x.requested_at desc limit 1) rd on true
  left join lateral (select e.params from media_edits e where e.result_media_id = m.id order by e.requested_at desc limit 1) e on true
 where m.lifecycle = 'review' and m.role = 'final' and m.status <> 'archived'`;

function pendingRedo(v: unknown): PendingRedo | null {
  const r = v as { id?: unknown; origin?: unknown; status?: unknown; words?: unknown; chips?: unknown; cant?: unknown; at?: unknown } | null;
  if (!r || typeof r !== "object" || !r.id) return null;
  return {
    id: String(r.id),
    byClaude: r.origin === "cloud-redo",
    failed: r.status === "failed",
    cant: typeof r.cant === "string" && r.cant ? r.cant : null,
    words: typeof r.words === "string" && r.words ? r.words : null,
    chips: Array.isArray(r.chips) ? r.chips.filter(isFeedbackChip) : [],
    at: iso(r.at)!,
  };
}

/**
 * Every video waiting in Review. F33 recency: newest FOOTAGE first (the edit's newest source recording,
 * `footageAt`), then the newest made; `order: "made"` = newest made first (the F27 order).
 */
export async function listReviewItems(db: AutoEditDb, opts: { limit?: number; mediaIds?: string[]; order?: "footage" | "made" } = {}): Promise<ReviewItem[]> {
  const only = opts.mediaIds?.filter(isUuid) ?? null;
  const order = opts.order === "made" ? "at desc, m.id desc" : "coalesce(footage_at, at) desc, at desc, m.id desc";
  const { rows } = await db.query(`select * from (${REVIEW_SQL} and ($2::uuid[] is null or m.id = any($2::uuid[]))) r order by ${order.replace(/\bm\.id\b/g, "id")} limit $1`, [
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
    const talkingBed = template === "talking" ? talkingStyleOrDefault(r.style).bed.mode : null;
    const cloud = r.origin === "cloud" || r.origin === "cloud-redo";
    const musicMode = cloud ? (edl?.sound ? "library" : "in-app") : options ? options.music.mode : talkingBed ? talkingBed : style?.ok ? style.style.music.mode : null;
    const info = !cloud && options && r.template_info && typeof r.template_info === "object" ? (r.template_info as TemplateInfo) : null;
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
      tiktokAsDraft: cloud ? musicMode === "in-app" && template !== "talking" : musicMode === "in-app" || (options?.tiktokDraft ?? false),
      soundId: edl?.sound?.soundId ?? null,
      sourceIds: Array.isArray(r.source_ids) ? (r.source_ids as unknown[]).map(String) : [],
      edl,
      createdAt: iso(r.at)!,
      redo: pendingRedo(r.redo),
      feedback: typeof r.feedback === "string" && r.feedback ? r.feedback : null,
      template,
      templateLabel: cloud && template === "montage" ? "Trading edit" : TEMPLATE_LABELS[template],
      templateInfo: info,
      captionTemplate: captionTemplateFor(info),
      cloud: cloud ? { caption: String(r.caption ?? ""), title: String(r.title ?? ""), note: typeof r.note === "string" && r.note ? r.note : null } : null,
      version: cloud && typeof (r.template_options as any)?.family === "string" ? { family: (r.template_options as any).family, label: String((r.template_options as any).version ?? "A") } : null,
      remakeOf: cloud && typeof (r.template_info as any)?.remakeOf === "string" ? (r.template_info as any).remakeOf : null,
      footageAt: iso(r.footage_at),
    };
  });
}

/** The Review nav badge: videos waiting for the creator, not the ones they sent back. */
export async function countReviewItems(db: AutoEditDb): Promise<number> {
  const { rows } = await db.query(`select count(*)::int as n from media m where m.lifecycle = 'review' and m.role = 'final' and m.status <> 'archived' and not ${SENT_BACK_SQL("m")}`);
  return Number(rows[0]?.n ?? 0);
}

export interface AutoEditJob {
  id: string;
  videoType: StyleType | TalkingType;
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
  videoType: r.video_type as StyleType | TalkingType,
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
    `select * from auto_edits where status in ('queued','running')
        or (status = 'failed' and finished_at > now() - make_interval(hours => $1::int) and feedback_parsed->>'cancelled' is null)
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
  if (!a) return { ok: false, error: "Only edits made by Claude or the app can be redone." };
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
  if (upd.rows.length === 1) {
    await dropCloudRedos(db, mediaId);
    return { ok: true };
  }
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
  if (!a) return { ok: false, error: "Only edits made by Claude or the app can be redone." };
  if (!isStyleType(a.video_type)) return { ok: false, error: "Talking edits keep the whole take, so there's nothing to tell the editor yet. Tap Redo, or change the Yap / Trading style." };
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
    if (!a) return { ok: false as const, error: "Only edits made by Claude or the app can be redone." };
    if (!isStyleType(a.video_type)) return { ok: false as const, error: "Talking edits keep the whole take, so there's nothing to tell the editor yet. Tap Redo, or change the Yap / Trading style." };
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
  const badEx = opts.placeSafe ? p.split.split.findIndex((d) => (d.exercises ?? []).some((x) => !opts.placeSafe!(x))) : -1;
  if (badEx >= 0) return { ok: false, error: `Day ${badEx + 1}: an exercise name looks like it names a place. Use the exercise's name only.` };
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

// ---------- F33: style examples (other creators' videos) ----------

/** What an example may teach: a template, or a type's style. */
export const EXAMPLE_FOR = ["workout", "physique", "yap", "trading", "montage", "gym-edit", "day-breakdown", "split-breakdown", "talking"] as const;
export type ExampleFor = (typeof EXAMPLE_FOR)[number];
export const isExampleFor = (v: unknown): v is ExampleFor => typeof v === "string" && (EXAMPLE_FOR as readonly string[]).includes(v);
export const EXAMPLE_MARK_MAX = 20;

export interface ExampleItem {
  mediaId: string;
  exampleFor: ExampleFor;
  name: string | null;
  durationS: number | null;
  posterUrl: string | null;
  lifecycle: string;
  /** When it was marked (or last changed). */
  markedAt: string;
}

export type MarkExampleResult = { ok: true; marked: number; rejectedPosts: number; derivedArchived: number } | { ok: false; error: string };

/**
 * Renders made FROM these clips (one level after another, at most 3): media derived from them, auto edits whose
 * sources include them, Studio/auto edits whose clips include them. Posted ones are history and stay as they are.
 */
async function derivedOutputs(q: AutoEditDb, ids: string[]): Promise<string[]> {
  const found = new Set<string>();
  let frontier = ids;
  for (let depth = 0; depth < 3 && frontier.length; depth++) {
    const { rows } = await q.query(
      `select distinct r.id from media r
        where not (r.id = any($1::uuid[])) and r.lifecycle <> 'posted' and (
          r.derived_from = any($1::uuid[])
          or exists (select 1 from auto_edits a where a.result_media_id = r.id and a.source_ids && $1::uuid[])
          or exists (select 1 from media_edits e where e.result_media_id = r.id and (e.source_media_id = any($1::uuid[])
                       or exists (select 1 from jsonb_array_elements(case when jsonb_typeof(e.params->'clips') = 'array' then e.params->'clips' else '[]'::jsonb end) c
                                   where c->>'mediaId' = any($1::text[])))))`,
      [frontier],
    );
    frontier = (rows as Array<{ id: string }>).map((r) => String(r.id)).filter((id) => !found.has(id) && !ids.includes(id));
    for (const id of frontier) found.add(id);
  }
  return [...found];
}

/**
 * Inside a transaction. Every post of the clips and of their derived renders is locked (`for update`, so the outbox
 * can't claim one meanwhile), then the clips (so no post can slip in between the read and the archive); a post already going out (publishing / unknown) refuses the whole mark in plain words.
 * Otherwise pending posts (draft / approved / queued / failed) are rejected with an event ("style-example" for the
 * clips, "contains-style-example" for the renders), the clips are marked and archived (posted stays posted, as
 * history), the renders are archived, and queued auto edits that would use the clips are stopped.
 */
async function markExamplesTx(q: AutoEditDb, ids: string[], exampleFor: ExampleFor): Promise<MarkExampleResult> {
  const derived = await derivedOutputs(q, ids);
  const all = [...ids, ...derived];
  const { rows: items } = await q.query(`select id, media_id, status from batch_items where media_id = any($1::uuid[]) order by id for update`, [all]);
  // Then the clips themselves, FOR NO KEY UPDATE (the lock the lifecycle trigger takes, 0024/0025), and only after
  // their posts: every other writer locks a post first and reaches its clip through that trigger, so this order adds
  // no deadlock. A post added before this lock was granted has committed by now (its trigger held the clip): read it
  // here, or the read above would miss it and it would stay pending on the archived example. One added after it
  // waits for this transaction and is then refused by 0025's re-check.
  await q.query(`select id from media where id = any($1::uuid[]) order by id for no key update`, [all]);
  const seen = (items as Array<{ id: string }>).map((r) => String(r.id));
  const late = await q.query(`select id, media_id, status from batch_items where media_id = any($1::uuid[]) and not (id = any($2::uuid[])) order by id`, [all, seen]);
  if (late.rows.length) {
    // Locked without waiting: a writer holding one of these posts may itself be waiting for the clip lock held here.
    const got = await q.query(`select id, media_id, status from batch_items where id = any($1::uuid[]) order by id for update skip locked`, [
      (late.rows as Array<{ id: string }>).map((r) => String(r.id)),
    ]);
    if (got.rows.length !== late.rows.length) return { ok: false, error: "A post was just added for one of these clips. Try again in a moment." };
    items.push(...got.rows);
  }
  const going = (items as Array<{ media_id: string; status: string }>).find((r) => r.status === "publishing" || r.status === "unknown");
  if (going)
    return {
      ok: false,
      error: ids.includes(String(going.media_id))
        ? "One of these clips is being posted right now (or its post's outcome isn't known yet). Check the calendar, then mark it."
        : "A video made from one of these clips is being posted right now (or its post's outcome isn't known yet). Check the calendar, then mark it.",
    };
  const pending = (items as Array<{ id: string; media_id: string; status: string }>).filter((r) => ["draft", "approved", "queued", "failed"].includes(r.status));
  for (const r of pending) {
    await q.query(`update batch_items set status = 'rejected', updated_at = now() where id = $1`, [r.id]);
    await q.query(`insert into batch_item_events (batch_item_id, kind, from_status, to_status, detail) values ($1, 'reject', $2, 'rejected', $3::jsonb)`, [
      r.id,
      r.status,
      JSON.stringify({ reason: ids.includes(String(r.media_id)) ? "style-example" : "contains-style-example" }),
    ]);
  }
  const upd = await q.query(
    `update media set example_for = $2,
            lifecycle = case when lifecycle = 'posted' then lifecycle else 'archived' end,
            lifecycle_at = case when lifecycle in ('posted','archived') then lifecycle_at else now() end,
            updated_at = now()
      where id = any($1::uuid[]) returning id`,
    [ids, exampleFor],
  );
  const arch = derived.length
    ? await q.query(`update media set lifecycle = 'archived', lifecycle_at = now(), updated_at = now() where id = any($1::uuid[]) and lifecycle not in ('posted','archived') returning id`, [derived])
    : { rows: [] };
  await q.query(
    `update auto_edits set status = 'failed', finished_at = now(), error = 'A clip in this edit was marked as a style example (another creator''s video).'
      where status = 'queued' and source_ids && $1::uuid[]`,
    [ids],
  );
  return { ok: true, marked: upd.rows.length, rejectedPosts: pending.length, derivedArchived: arch.rows.length };
}

/**
 * "Use as style example" (Library): the clips are OTHER CREATORS' videos. They teach `exampleFor` (a template or a
 * type's style) and are never footage or posted again: example_for is set, the clip is archived (one already posted
 * stays posted, as history), its pending posts are rejected (with an event), renders made from it are archived with
 * their pending posts rejected (`derivedArchived`), and migration 0023's guard refuses any new post of it. Refused
 * while a post of one of them (or of a render) is going out. Settings audit.
 */
export async function markAsExample(db: AutoEditDb, mediaIds: string[], exampleFor: ExampleFor): Promise<MarkExampleResult> {
  if (!isExampleFor(exampleFor)) return { ok: false, error: "Pick what the example teaches (a template or a video type)." };
  const ids = [...new Set((mediaIds ?? []).map((x) => String(x).toLowerCase()))];
  if (!ids.length || ids.length > EXAMPLE_MARK_MAX) return { ok: false, error: `Pick 1 to ${EXAMPLE_MARK_MAX} videos.` };
  if (!ids.every(isUuid)) return { ok: false, error: "One of those isn't a library video." };
  const found = await db.query(`select id from media where id = any($1::uuid[])`, [ids]);
  if (found.rows.length !== ids.length) return { ok: false, error: "One of those isn't in the library any more." };
  return withTx(db, async (q) => {
    const r = await markExamplesTx(q, ids, exampleFor);
    if (r.ok)
      await writeAudit(
        q,
        `Marked ${r.marked} video${r.marked === 1 ? "" : "s"} as style example${r.marked === 1 ? "" : "s"} (${exampleFor}); never posted${r.derivedArchived ? `; ${r.derivedArchived} video${r.derivedArchived === 1 ? "" : "s"} made from ${r.marked === 1 ? "it" : "them"} archived` : ""}`,
      );
    return r;
  });
}

/** Files examples under the format they really show (an editing session looked at them). Only videos that are examples already. */
export async function refileExamples(db: AutoEditDb, raw: unknown): Promise<{ ok: true; filed: number } | { ok: false; errors: string[] }> {
  const list = (Array.isArray(raw) ? raw : []) as Array<{ id?: unknown; format?: unknown } | null>;
  if (!list.length || list.length > EXAMPLE_MARK_MAX) return { ok: false, errors: [`Give 1 to ${EXAMPLE_MARK_MAX} examples.`] };
  const errors: string[] = [];
  const by = new Map<ExampleFor, string[]>();
  for (const e of list) {
    const id = String(e?.id ?? "").toLowerCase();
    const tag = id.slice(0, 8) || "?";
    const format = e?.format;
    if (!isUuid(id)) errors.push(`${tag}: that isn't an example.`);
    else if (!isExampleFor(format)) errors.push(`${tag}: that format doesn't exist.`);
    else by.set(format, [...(by.get(format) ?? []), id]);
  }
  const ids = [...by.values()].flat();
  const { rows } = await db.query(`select id from media where id = any($1::uuid[]) and example_for is not null`, [ids]);
  const have = new Set((rows as Array<{ id: string }>).map((r) => String(r.id)));
  for (const id of ids) if (!have.has(id)) errors.push(`${id.slice(0, 8)}: that isn't an example.`);
  if (errors.length) return { ok: false, errors };
  for (const [format, group] of by) {
    const r = await markAsExample(db, group, format);
    if (!r.ok) return { ok: false, errors: [r.error] };
  }
  return { ok: true, filed: ids.length };
}

/**
 * "Not an example": clears example_for and puts the clip back in the Library as New (marking had archived it, so it
 * used to stay invisible to every editor after being unmarked). One already posted stays posted. Audit.
 */
export async function unmarkExample(db: AutoEditDb, mediaIds: string[]): Promise<{ ok: true; unmarked: number } | { ok: false; error: string }> {
  const ids = [...new Set((mediaIds ?? []).map((x) => String(x).toLowerCase()))].filter(isUuid);
  if (!ids.length) return { ok: false, error: "Pick at least one example." };
  const upd = await db.query(`update media set example_for = null, updated_at = now(),
            lifecycle = case when lifecycle = 'archived' then 'new' else lifecycle end,
            lifecycle_at = case when lifecycle = 'archived' then now() else lifecycle_at end
      where id = any($1::uuid[]) and example_for is not null returning id`, [ids]);
  if (upd.rows.length) await writeAudit(db, `${upd.rows.length} video${upd.rows.length === 1 ? " is" : "s are"} no longer a style example`);
  return { ok: true, unmarked: upd.rows.length };
}

/** The marked examples (Styles lists them per template), newest first. */
export async function listExamples(db: AutoEditDb, exampleFor?: ExampleFor | null): Promise<ExampleItem[]> {
  const { rows } = await db.query(
    `select id, example_for, source_path, duration_s, poster_key, lifecycle, updated_at from media
      where example_for is not null and ($1::text is null or example_for = $1) order by updated_at desc, id limit 200`,
    [exampleFor ?? null],
  );
  return (rows as Array<Record<string, unknown>>).map((r) => {
    const d = Number(r.duration_s);
    return {
      mediaId: String(r.id),
      exampleFor: r.example_for as ExampleFor,
      name: fileName(r.source_path),
      durationS: Number.isFinite(d) && d > 0 ? d : null,
      posterUrl: r.poster_key ? posterUrl(String(r.id)) : null,
      lifecycle: String(r.lifecycle),
      markedAt: iso(r.updated_at)!,
    };
  });
}

// ---------- F33: template parameters and learning them from examples ----------

export async function getTemplateParams<T extends LearnableTemplate>(db: AutoEditDb, template: T): Promise<TemplateParamsMap[T]> {
  return templateParamsOrDefault(template, await readSetting(db, templateParamsKey(template)));
}

/** Saves a template's parameters (forced inside the bounds), with the settings audit when they changed. */
export async function setTemplateParams<T extends LearnableTemplate>(db: AutoEditDb, template: T, raw: unknown): Promise<{ ok: true; params: TemplateParamsMap[T]; changes: ReturnType<typeof templateParamsDiff> } | { ok: false; error: string }> {
  if (!isLearnableTemplate(template)) return { ok: false, error: "Pick a template from the list." };
  const before = await getTemplateParams(db, template);
  const params = clampTemplateParams(template, raw, before);
  const changes = templateParamsDiff(template, before, params);
  if (changes.length) {
    await writeSetting(db, templateParamsKey(template), params);
    await writeAudit(db, `${TEMPLATE_LABELS[template]} parameters changed (${changes.map((c) => c.label.toLowerCase()).join(", ")})`.slice(0, 280));
  }
  return { ok: true, params, changes };
}

export const templateLearnKey = (t: LearnableTemplate): string => `template_learn.${t}`;

export interface TemplateLearnState<T extends LearnableTemplate = LearnableTemplate> {
  status: "queued" | "running" | "done" | "failed";
  template: T;
  exampleIds: string[];
  requestedAt: string;
  finishedAt?: string;
  /** The parameters it would become (bounded) and what changes against the saved ones. */
  proposed?: TemplateParamsMap[T];
  changes?: Array<{ field: string; label: string; from: string; to: string }>;
  measured?: TemplateMeasurement;
  error?: string;
  acceptedAt?: string;
}

/**
 * "Learn from examples" for a template: marks 1–5 videos as its examples (markAsExample: archived, never posted, never
 * footage) and queues the measurement. Poll getTemplateLearn; "Use these" = acceptTemplateProposal.
 */
export async function requestTemplateLearn(db: AutoEditDb, template: LearnableTemplate, mediaIds: string[], now: Date = new Date()): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!isLearnableTemplate(template)) return { ok: false, error: "Pick a template from the list." };
  const ids = [...new Set((mediaIds ?? []).map((x) => String(x).toLowerCase()))];
  if (ids.length < 1 || ids.length > STYLE_LEARN_MAX) return { ok: false, error: `Pick 1 to ${STYLE_LEARN_MAX} example videos.` };
  if (!ids.every(isUuid)) return { ok: false, error: "One of those isn't a library video." };
  const { rows } = await db.query(`select id from media where id = any($1::uuid[]) and coalesce(r2_key, '') <> ''`, [ids]);
  if (rows.length !== ids.length) return { ok: false, error: "An example isn't uploaded yet. Wait for it to finish, then try again." };
  return withTx(db, async (q) => {
    const marked = await markExamplesTx(q, ids, template);
    if (!marked.ok) return marked;
    const state: TemplateLearnState = { status: "queued", template, exampleIds: ids, requestedAt: now.toISOString() };
    await writeSetting(q, templateLearnKey(template), state);
    await writeAudit(q, `Learning ${TEMPLATE_LABELS[template]} from ${ids.length} example${ids.length === 1 ? "" : "s"} (marked as examples, never posted)`);
    return { ok: true as const };
  });
}

export async function getTemplateLearn<T extends LearnableTemplate>(db: AutoEditDb, template: T): Promise<TemplateLearnState<T> | null> {
  const v = await readSetting(db, templateLearnKey(template));
  return v && typeof v === "object" ? (v as TemplateLearnState<T>) : null;
}

/** "Use these": saves the proposal as template_params.<template>. */
export async function acceptTemplateProposal<T extends LearnableTemplate>(db: AutoEditDb, template: T, now: Date = new Date()) {
  const st = await getTemplateLearn(db, template);
  if (!st || st.status !== "done" || !st.proposed) return { ok: false as const, error: "There's no finished suggestion to use yet." };
  const saved = await setTemplateParams(db, template, st.proposed);
  if (saved.ok) await writeSetting(db, templateLearnKey(template), { ...st, acceptedAt: now.toISOString() });
  return saved;
}

/** Worker: claim the oldest queued template-learn request (atomic). */
export async function claimTemplateLearn(db: AutoEditDb): Promise<TemplateLearnState | null> {
  const { rows } = await db.query(
    `update settings set value = jsonb_set(value, '{status}', '"running"'), updated_at = now()
      where key = (select key from settings where key like 'template\_learn.%' and value->>'status' = 'queued'
                    order by value->>'requestedAt' limit 1 for update skip locked)
      returning key, value`,
  );
  const r = rows[0] as { key: string; value: TemplateLearnState } | undefined;
  if (!r) return null;
  const t = r.key.slice("template_learn.".length);
  return isLearnableTemplate(t) ? { ...r.value, template: t } : null;
}

/** Worker: store the result (only over the run it claimed). */
export async function finishTemplateLearn(db: AutoEditDb, claimed: TemplateLearnState, patch: Partial<TemplateLearnState>, now: Date = new Date()): Promise<boolean> {
  const next: TemplateLearnState = { ...claimed, ...patch, status: patch.status ?? "done", finishedAt: now.toISOString() };
  const { rows } = await db.query(
    `update settings set value = $2::jsonb, updated_at = now() where key = $1 and value->>'status' = 'running' and value->>'requestedAt' = $3 returning key`,
    [templateLearnKey(claimed.template), JSON.stringify(next), claimed.requestedAt],
  );
  return rows.length === 1;
}

// ---------- F33: the talking style (Styles → Yap / Trading) ----------

export async function getTalkingStyle(db: AutoEditDb, type: TalkingType): Promise<TalkingStyle> {
  return talkingStyleOrDefault(await readSetting(db, talkingStyleKey(type)));
}

/** Validates (a sound that exists) and saves talking_style.<type>, with the settings audit when it changed. */
export async function setTalkingStyle(db: AutoEditDb, type: TalkingType, raw: unknown): Promise<{ ok: true; style: TalkingStyle } | { ok: false; error: string }> {
  if (!isTalkingType(type)) return { ok: false, error: "Pick Yap or Trading." };
  const p = parseTalkingStyle(raw);
  if (!p.ok) return p;
  if (p.style.bed.mode === "library" && p.style.bed.soundId) {
    const x = await db.query("select 1 from sounds where id = $1 and archived_at is null", [p.style.bed.soundId]);
    if (!x.rows.length) return { ok: false, error: "That sound isn't in Sounds any more. Pick another one." };
  }
  const before = await getTalkingStyle(db, type);
  if (JSON.stringify(before) === JSON.stringify(p.style)) return { ok: true, style: p.style };
  await writeSetting(db, talkingStyleKey(type), p.style);
  await writeAudit(db, `${type === "yap" ? "Yap" : "Trading"} talking style changed`);
  return { ok: true, style: p.style };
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
  // F33: examples are other creators' videos: marked (archived, never posted or used as footage).
  return withTx(db, async (q) => {
    const marked = await markExamplesTx(q, ids, type);
    if (!marked.ok) return marked;
    const state: StyleLearnState = { status: "queued", exampleIds: ids, requestedAt: now.toISOString() };
    await writeSetting(q, styleLearnKey(type), state);
    return { ok: true as const };
  });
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
