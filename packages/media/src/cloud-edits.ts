/**
 * Edits made by Claude in a cloud session (docs/runbooks/cloud-editor.md), the db side shared by the web's token
 * API (/app/api/editor), the Review page and the worker's ingest. The session can only: read the clips that may be
 * used, hand in a finished edit (it lands in Review) and read what the creator said. Nothing here approves,
 * schedules, publishes or deletes.
 */
import { LONG_TAKE_S, NOT_EXAMPLE_SQL, REDO_PENDING_SQL, SENT_BACK_SQL } from "@autopilot/core";
import { outputDuration, parseEdl, type Edl } from "./edl.js";
import { checkCloudEdit, CLOUD_TEMPLATES, hashtagProblem, isCloudTemplate, isCloudVideoType, mentionsWeight, type CloudTemplate, type CloudVideoType } from "./cloud-rules.js";
import { getSoundNotes, soundMisfit, type SoundUse } from "./cloud-sounds.js";
import { getClipNotes, styleSources, type ClipNote, type StyleSource } from "./cloud-clips.js";
import { addCloudNote, getCloudNotes, getCloudRules, type CloudNote, type CloudRules } from "./cloud-memory.js";
import { askOf, dropWork, getAsk, workDone, type CloudAsk } from "./cloud-queue.js";
import { earlierTries, madeFrom, remakeProblem } from "./cloud-remake.js";
import { raiseCantMake, raiseEditReady } from "./edit-alerts.js";
import type { AutoEditDb } from "./sessions.js";

export { localDay } from "./sessions.js"; // the web may import this file, not sessions.ts itself

export const CLOUD_EDIT_FOLDER = "Claude edits";
export const CLOUD_ORIGIN = "cloud";
/** The creator tapped Redo on a cloud edit: waits as 'queued' for the next session (never the worker's auto-editor). */
export const CLOUD_REDO_ORIGIN = "cloud-redo";
/** Most cloud edits waiting in Review at once, so a runaway session can't bury the creator. What he asked for always gets in. */
export const CLOUD_REVIEW_MAX = 25;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);
const iso = (v: unknown): string | null => (v == null ? null : new Date(v as string).toISOString());
const num = (v: unknown): number | null => {
  const n = Number(v);
  return v != null && Number.isFinite(n) && n > 0 ? n : null;
};
const line = (v: unknown, max: number): string | null => {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t ? [...t].slice(0, max).join("") : null;
};
const fileName = (p: unknown): string | null => (typeof p === "string" && p ? p.split(/[\\/]/).pop() || null : null);

// ---------- Clips ----------

/**
 * `m` is a raw talking take, or any recording over 10 min (the uploader files those as final too), whose first shorts already went out: an hour-long recording gives many, so `used` doesn't
 * close it for the talking template. Its next short may show nothing any earlier video showed (earlierRanges).
 */
const REUSABLE_SQL = `((m.role = 'raw' or m.duration_s > ${LONG_TAKE_S}) and m.lifecycle = 'used' and coalesce(m.video_type, 'yap') in ('yap','trading'))`;
/** `m` may be used by a cloud edit: the creator's own clip, still in the library, not on the calendar or posted. */
const SOURCE_SQL = `(m.status <> 'archived' and coalesce(m.r2_key, '') <> '' and ${NOT_EXAMPLE_SQL("m")}
  and not exists (select 1 from media_edits e where e.result_media_id = m.id)
  and not exists (select 1 from auto_edits x where x.result_media_id = m.id))`;
/** Edit `a` (its result `r`) is alive: not failed, not discarded, not a Redo still waiting for a session. */
const LIVE_EDIT_SQL = `a.status <> 'failed' and coalesce(r.lifecycle, '') <> 'archived' and not (a.origin = '${CLOUD_REDO_ORIGIN}' and a.status = 'queued')`;

export interface CloudClip {
  id: string;
  name: string | null;
  folder: string | null;
  /** The creator's own type; null = never set (the session looks at the footage and decides). */
  videoType: string | null;
  topic: string | null;
  role: string;
  /** new = unsorted; ready = the creator filed it Ready to post; used = already in a posted edit (split breakdowns may recap it). */
  lifecycle: string;
  durationS: number | null;
  /** Pixels as it plays (a phone's turn flag applied); null = unknown. */
  width: number | null;
  height: number | null;
  recordedAt: string;
  /** Parts of it that live edits already show ([in, out] seconds): cut something else. */
  shown: Array<[number, number]>;
  /** What an earlier session saw in it (null = nobody has looked yet). Finished and skipped ones aren't footage. */
  note: ClipNote | null;
}

/** Everything an edit has on screen, as parts of its clips: its cuts, and what lies over a talk (covers). */
export const onScreen = (e: Pick<Edl, "clips" | "covers">): Array<{ mediaId: string; inS: number; outS: number }> => [
  ...e.clips,
  ...(e.covers ?? []).map((c) => ({ mediaId: c.mediaId, inS: c.inS, outS: Math.round((c.inS + c.endS - c.startS) * 1000) / 1000 })),
];
/** The same from a stored edit (`plan` = a jsonb column), as one jsonb list in the shape of its clips. */
const ON_SCREEN_SQL = (plan: string) => `(select coalesce(jsonb_agg(x), '[]'::jsonb) from (
    select c as x from jsonb_array_elements(case when jsonb_typeof(${plan}->'clips') = 'array' then ${plan}->'clips' else '[]'::jsonb end) c
    union all
    select jsonb_build_object('mediaId', c->'mediaId', 'inS', c->'inS', 'outS', (c->>'inS')::numeric + (c->>'endS')::numeric - (c->>'startS')::numeric)
      from jsonb_array_elements(case when jsonb_typeof(${plan}->'covers') = 'array' then ${plan}->'covers' else '[]'::jsonb end) c) parts)`;

/** What live edits already show of these clips (`skip` = the edit being redone and the other versions of the same video; split breakdowns are recaps, so they don't count). */
async function shownRanges(db: AutoEditDb, ids: string[], skip: readonly string[] = []): Promise<Map<string, Array<[number, number]>>> {
  const out = new Map<string, Array<[number, number]>>();
  if (!ids.length) return out;
  const { rows } = await db.query(
    `select ${ON_SCREEN_SQL("coalesce(a.edl, e.params)")} as clips from auto_edits a left join media r on r.id = a.result_media_id
       left join lateral (select params from media_edits where result_media_id = r.id order by requested_at desc limit 1) e on true
      where a.source_ids && $1::uuid[] and ${LIVE_EDIT_SQL} and not (a.id = any($2::uuid[])) and a.template <> 'split-breakdown'`,
    [ids, skip],
  );
  for (const r of rows as Array<{ clips: unknown }>)
    for (const c of Array.isArray(r.clips) ? r.clips : []) {
      if (!ids.includes(c?.mediaId) || !Number.isFinite(c.inS) || !Number.isFinite(c.outS)) continue;
      out.set(c.mediaId, [...(out.get(c.mediaId) ?? []), [c.inS, c.outS]]);
    }
  return out;
}

/** Ranges closer than this (about a frame) touch; they don't share footage. */
const TOUCH_S = 0.05;
/** The whole clip: an edit that doesn't say which part it took. */
const WHOLE: [number, number] = [0, 1e9];

/**
 * Everything any earlier edit took from these clips, posted ones included: Claude's and the app's edits, Studio and
 * reel edits, split breakdowns and copies made from the clip. Only failed and discarded ones don't count.
 */
async function earlierRanges(db: AutoEditDb, ids: string[], skip: readonly string[] = []): Promise<Map<string, Array<[number, number]>>> {
  const out = new Map<string, Array<[number, number]>>();
  if (!ids.length) return out;
  const { rows } = await db.query(
    `select a.source_ids as ids, ${ON_SCREEN_SQL("a.edl")} as clips from auto_edits a
       left join media r on r.id = a.result_media_id
      where a.source_ids && $1::uuid[] and a.edl is not null and ${LIVE_EDIT_SQL} and not (a.id = any($2::uuid[]))
     union all
     select array[e.source_media_id], e.params->'clips' from media_edits e left join media r on r.id = e.result_media_id
      where e.status <> 'failed' and coalesce(r.lifecycle, '') <> 'archived'
        and not exists (select 1 from auto_edits a where a.id = any($2::uuid[]) and a.result_media_id = e.result_media_id)
        and (e.source_media_id = any($1::uuid[]) or exists (
          select 1 from jsonb_array_elements(case when jsonb_typeof(e.params->'clips') = 'array' then e.params->'clips' else '[]'::jsonb end) c where lower(c->>'mediaId') = any($1::uuid[]::text[])))
     union all
     select array[r.derived_from], null from media r
      where r.derived_from = any($1::uuid[]) and r.lifecycle <> 'archived' and not exists (select 1 from media_edits e where e.result_media_id = r.id)`,
    [ids, skip],
  );
  const add = (id: string, range: [number, number]) => {
    const have = out.get(id) ?? [];
    if (!have.some(([a, b]) => a === range[0] && b === range[1])) out.set(id, [...have, range]);
  };
  for (const r of rows as Array<{ ids: string[]; clips: unknown }>) {
    if (!Array.isArray(r.clips)) {
      for (const id of r.ids) if (ids.includes(id)) add(id, WHOLE);
      continue;
    }
    for (const c of r.clips) {
      const id = String(c?.mediaId).toLowerCase();
      if (ids.includes(id)) add(id, Number.isFinite(c.inS) && Number.isFinite(c.outS) ? [c.inS, c.outS] : WHOLE);
    }
  }
  for (const list of out.values()) list.sort((a, b) => a[0] - b[0]);
  return out;
}

/**
 * How new a clip is: when it was filmed. An old talk he uploads now is new to a session, so talks go by the later of
 * filmed and uploaded, and so does anything uploaded in the last two weeks.
 */
const NEWNESS_SQL = `case when m.video_type in ('yap','trading') or m.duration_s > ${LONG_TAKE_S} or m.created_at > now() - interval '14 days'
            then greatest(coalesce(m.captured_at, m.created_at), m.created_at) else coalesce(m.captured_at, m.created_at) end`;

export const CLIPS_MAX = 1000;
export interface CloudClipQuery {
  sinceDays?: number;
  limit?: number;
  /** Leave out this many of the newest first (the next page). */
  skip?: number;
  videoType?: string | null;
  includeUsed?: boolean;
  /** Only the ones no session has written a line about. */
  unseen?: boolean;
  onlyIds?: string[];
}
/** Clips a session may cut from, newest first. Untyped and Ready clips are included on purpose, and so are used talking takes. */
export const listCloudClips = async (db: AutoEditDb, opts: CloudClipQuery = {}): Promise<CloudClip[]> => (await pageCloudClips(db, opts)).clips;

/** The same, with how many there are in all: a full library never fits in one list, so a session has to know there's more. */
export async function pageCloudClips(db: AutoEditDb, opts: CloudClipQuery = {}): Promise<{ clips: CloudClip[]; total: number }> {
  const notes = await getClipNotes(db);
  const { rows } = await db.query(
    `select m.id, m.source_path, m.folder, m.video_type, m.topic, m.role, m.lifecycle, m.duration_s, m.width, m.height, count(*) over ()::int as total,
            coalesce(m.qa->'probe'->>'rotation', '0') in ('90','270') as turned, ${REUSABLE_SQL} as reusable, coalesce(m.captured_at, m.created_at) as at
       from media m
      where ${SOURCE_SQL} and (m.lifecycle = any($1::text[]) or (${REUSABLE_SQL} and (m.video_type is not null or m.duration_s > ${LONG_TAKE_S}))) and ${NEWNESS_SQL} > now() - make_interval(days => $2::int)
        and ($3::text is null or m.video_type = $3) and ($5::uuid[] is null or m.id = any($5::uuid[])) and ($6::uuid[] is null or m.id <> all($6::uuid[]))
      order by ${NEWNESS_SQL} desc, m.id limit $4 offset $7`,
    [
      opts.includeUsed ? ["new", "ready", "used"] : ["new", "ready"],
      Math.max(1, Math.min(3650, opts.sinceDays ?? 60)),
      opts.videoType ?? null,
      Math.max(1, Math.min(CLIPS_MAX, opts.limit ?? 150)),
      opts.onlyIds ?? null,
      opts.unseen ? Object.keys(notes) : null,
      Math.max(0, opts.skip ?? 0),
    ],
  );
  const idsOf = (reusable: boolean) => (rows as Array<{ id: string; reusable: boolean }>).filter((r) => r.reusable === reusable).map((r) => String(r.id));
  const shown = new Map([...(await shownRanges(db, idsOf(false))), ...(await earlierRanges(db, idsOf(true)))]);
  const clips = (rows as Array<Record<string, unknown>>).map((r) => ({
    id: String(r.id),
    name: fileName(r.source_path),
    folder: (r.folder as string | null) ?? null,
    videoType: (r.video_type as string | null) ?? null,
    topic: (r.topic as string | null) ?? null,
    role: String(r.role),
    lifecycle: String(r.lifecycle),
    durationS: num(r.duration_s),
    width: num(r.turned ? r.height : r.width),
    height: num(r.turned ? r.width : r.height),
    recordedAt: iso(r.at)!,
    shown: shown.get(String(r.id)) ?? [],
    note: notes[String(r.id)] ?? null,
  }));
  return { clips, total: Number(rows[0]?.total ?? 0) };
}

export interface CloudSound {
  id: string;
  name: string;
  durationS: number | null;
  bpm: number | null;
  /** Second of the drop, when measured. */
  dropS: number | null;
  lufs: number | null;
  /** Words a minute that are heard in it. */
  wpm: number | null;
  /** What he uploaded it for, and his own words about it. */
  use: SoundUse;
  his: string;
  /** What a session wrote after listening; empty = nobody has yet. */
  line: string;
  /** Edits that used it lately (rotate away from the used ones). */
  recentUses: number;
}
export async function listCloudSounds(db: AutoEditDb): Promise<CloudSound[]> {
  const { rows } = await db.query(
    `select s.id, s.name, s.duration_s, s.bpm, s.beat_drop,
            (select count(*)::int from media_edits e where e.sound_id = s.id and e.requested_at > now() - interval '30 days') as uses
       from sounds s where s.archived_at is null order by s.created_at, s.id limit 200`,
  );
  const notes = await getSoundNotes(db);
  return (rows as Array<Record<string, any>>).map((r) => {
    const n = notes[String(r.id)];
    return { id: String(r.id), name: String(r.name), durationS: num(r.duration_s), bpm: num(r.bpm), dropS: num(r.beat_drop?.t), lufs: n?.lufs ?? null, wpm: n?.wpm ?? null, use: n?.use ?? "any", his: n?.his ?? "", line: n?.line ?? "", recentUses: Number(r.uses) };
  });
}

/** The storage key behind a clip, example, finished video or sound the session may download; null for anything else. */
export async function cloudFileKey(db: AutoEditDb, kind: "clip" | "sound", id: string): Promise<string | null> {
  if (!isUuid(id)) return null;
  const { rows } =
    kind === "sound"
      ? await db.query(`select r2_key from sounds where id = $1 and archived_at is null`, [id])
      : await db.query(`select m.r2_key from media m where m.id = $1 and coalesce(m.r2_key, '') <> ''
             and ((${SOURCE_SQL} and m.lifecycle in ('new','ready','used')) or m.example_for is not null
               or (m.role = 'final' and m.status <> 'archived' and m.lifecycle in ('review','ready','scheduled','posted')))`, [id]);
  return rows[0]?.r2_key ? String(rows[0].r2_key) : null;
}

// ---------- Handing in ----------

export interface CloudEditInput {
  template?: unknown;
  videoType?: unknown;
  edl?: unknown;
  caption?: unknown;
  title?: unknown;
  /** One line for the Review card: why it was cut this way. */
  note?: unknown;
  /** A waiting Redo (cloudState().redos) this edit answers. */
  redoId?: unknown;
  /** Something he asked for (cloud-queue.ts) that this edit answers. */
  askId?: unknown;
  /** Another version (other words on screen, another opening) of an edit still waiting in Review. */
  variantOf?: unknown;
  /** Claude's own edit still waiting in Review that this one takes the place of: his words about another video showed the same fault. */
  fixOf?: unknown;
  /** What the bench did to the picture (light, crop, share of gym sound). Only kept, so a later session can start from it. */
  bench?: unknown;
}
/** The caption lint (packages/research lintText), injected: returns plain-word problems, [] = fine. "speech" = his own spoken words: only places and private things count. */
export type CloudLint = (text: string, kind: "caption" | "title" | "hook" | "speech") => string[];

export interface CheckedCloudEdit {
  template: CloudTemplate;
  videoType: CloudVideoType;
  edl: Edl;
  sourceIds: string[];
  caption: string;
  title: string;
  note: string | null;
  redoId: string | null;
  askId: string | null;
  variantOf: string | null;
  fixOf: string | null;
  bench: BenchSettings | null;
  /** The posted video this is a new try of (cloud-remake.ts). */
  remakeOf: string | null;
  durationS: number;
}
/** A box in the picture, as shares of it: left, top, width, height. */
export type HideBox = [number, number, number, number];
/** What mustn't be seen in a clip (a gym's name, a screen, a notice), for footage where the camera stands still. */
export interface Hide {
  /** Go in closer until it's outside: left, top and how much of the picture stays (0.6 to 1). */
  zoom?: [number, number, number];
  /** Blurred until nothing can be read. */
  blur?: HideBox[];
  /** Filled in from what's around it: a sign on a plain wall or window that nothing passes. */
  paint?: HideBox[];
}
/** scripts/editor Plan fields the EDL doesn't carry. */
export interface BenchSettings {
  gamma?: Record<string, number>;
  focus?: number | Array<number | null>;
  gymShare?: number;
  light?: "darker" | "brighter";
  /** Clip id → what's hidden in it, so a later change of the edit doesn't bring it back. */
  hide?: Record<string, Hide>;
}
const between = (v: unknown, lo: number, hi: number): v is number => typeof v === "number" && v >= lo && v <= hi;
/** One clip's `hide`, or null when it isn't one. Strict: a box that's a little wrong would show what it should hide. */
export function parseHide(v: unknown): Hide | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (Object.keys(o).some((k) => !["zoom", "blur", "paint"].includes(k))) return null;
  const inside = (at: unknown, size: unknown, min: number) => between(size, min, 1) && between(at, 0, 1) && at + size <= 1.0001;
  const boxes = (b: unknown) => b === undefined || (Array.isArray(b) && b.length >= 1 && b.length <= 6 && b.every((x) => Array.isArray(x) && x.length === 4 && inside(x[0], x[2], 0.01) && inside(x[1], x[3], 0.01)));
  const z = o.zoom;
  if (z !== undefined && !(Array.isArray(z) && z.length === 3 && inside(z[0], z[2], 0.6) && inside(z[1], z[2], 0.6))) return null;
  return boxes(o.blur) && boxes(o.paint) && Object.keys(o).length ? (o as Hide) : null;
}
/** Keeps what makes sense and drops the rest: nothing is rendered from it here. */
export function parseBench(v: unknown): BenchSettings | null {
  const o = (v && typeof v === "object" && !Array.isArray(v) ? v : {}) as Record<string, unknown>;
  const gamma = Object.fromEntries(Object.entries(o.gamma && typeof o.gamma === "object" ? o.gamma : {}).filter(([id, g]) => isUuid(id) && between(g, 0.4, 2.5)).slice(0, 60)) as Record<string, number>;
  const focus = between(o.focus, 0, 1) ? o.focus : Array.isArray(o.focus) && o.focus.length <= 60 && o.focus.every((x) => x === null || between(x, 0, 1)) ? (o.focus as Array<number | null>) : undefined;
  const hide = Object.fromEntries(Object.entries(o.hide && typeof o.hide === "object" ? o.hide : {}).flatMap(([id, h]) => (isUuid(id) && parseHide(h) ? [[id, parseHide(h)!]] : [])).slice(0, 60));
  const out: BenchSettings = { ...(Object.keys(gamma).length ? { gamma } : {}), ...(focus != null ? { focus } : {}), ...(between(o.gymShare, 0, 1) ? { gymShare: o.gymShare } : {}), ...(o.light === "darker" || o.light === "brighter" ? { light: o.light } : {}), ...(Object.keys(hide).length ? { hide } : {}) };
  return Object.keys(out).length ? out : null;
}
export type CheckResult = { ok: true; edit: CheckedCloudEdit; warnings: string[] } | { ok: false; errors: string[] };

const REDO_OPEN_SQL = `a.origin = '${CLOUD_REDO_ORIGIN}' and a.status in ('queued','failed') and ${REDO_PENDING_SQL("a")}
  and exists (select 1 from auto_edits o join media r on r.id = o.result_media_id where o.id = a.replaces and r.lifecycle = 'review')
  and not exists (select 1 from auto_edits n where n.replaces = a.replaces and n.id <> a.id and n.status in ('queued','running','done') and n.requested_at > a.requested_at)`;

/** Most versions of one video at a time. */
export const CLOUD_VERSIONS_MAX = 3;
interface Family {
  /** Every edit of this video: its versions and what they replaced. */
  ids: string[];
  /** The clips it was cut from (its own footage stays usable once one version is posted). */
  sources: string[];
  /** Versions that are out or on their way. */
  live: Array<{ id: string; edl: unknown; version: string }>;
  root: string;
  template: string;
  /** The finished videos of all of them. */
  media: string[];
  /** A new try of this posted video. */
  remakeOf: string | null;
}
/**
 * The versions of the video edit `id` belongs to. They share `template_options` {"family": first edit, "version": "A"}
 * (a column only the app's own gym templates use otherwise); a video with one version has none.
 */
async function familyOf(db: AutoEditDb, id: string): Promise<Family | null> {
  const { rows } = await db.query(
    `with me as (select coalesce((template_options->>'family')::uuid, id) as root, template from auto_edits where id = $1)
     select a.id, a.edl, a.source_ids, a.status, a.template_options->>'version' as version, a.template_info->>'remakeOf' as remake_of, a.result_media_id, r.lifecycle, me.root, me.template
       from auto_edits a cross join me left join media r on r.id = a.result_media_id
      where a.id = $1 or a.id = me.root or a.template_options->>'family' = me.root::text`,
    [id],
  );
  if (!rows[0]) return null;
  const all = rows as Array<Record<string, any>>;
  return {
    ids: all.map((r) => String(r.id)),
    sources: [...new Set(all.flatMap((r) => (r.source_ids as string[]).map(String)))],
    live: all.filter((r) => ["running", "done"].includes(r.status) && r.lifecycle !== "archived").map((r) => ({ id: String(r.id), edl: r.edl, version: String(r.version ?? "A") })),
    root: String(rows[0].root),
    template: String(rows[0].template),
    media: all.flatMap((r) => (r.result_media_id ? [String(r.result_media_id)] : [])),
    remakeOf: all.map((r) => r.remake_of as string | null).find((x) => !!x) ?? null,
  };
}
const sameVideo = (a: Edl, raw: unknown): boolean => {
  const b = parseEdl(raw);
  const key = (e: Edl) => JSON.stringify([e.clips, e.covers ?? null, e.texts, e.captions ?? null, e.sound]);
  return b.ok && key(a) === key(b.edl);
};

/** Every rule, before a byte is uploaded: the hard editing rules, the words, the clips, repeats. */
/** One of Claude's own edits he hasn't decided on: in Review and not sent back. `lock` = hold it, inside a transaction. */
async function stillWaiting(q: AutoEditDb, id: string, lock = false): Promise<boolean> {
  const { rows } = await q.query(
    `select r.id from auto_edits a join media r on r.id = a.result_media_id
      where a.id = $1 and a.origin in ('${CLOUD_ORIGIN}','${CLOUD_REDO_ORIGIN}') and a.status = 'done' and r.lifecycle = 'review' and not ${SENT_BACK_SQL("r")}${lock ? " for update of r" : ""}`,
    [id],
  );
  return rows.length > 0;
}

export async function checkCloudHandIn(db: AutoEditDb, input: CloudEditInput, lint: CloudLint): Promise<CheckResult> {
  const no = (...errors: string[]): CheckResult => ({ ok: false, errors });
  if (!isCloudTemplate(input?.template)) return no(`template: ${CLOUD_TEMPLATES.join(", ")}.`);
  if (!isCloudVideoType(input.videoType)) return no("videoType: workout, physique, yap or trading.");
  const template = input.template;
  const videoType = input.videoType;
  const parsed = parseEdl(input.edl);
  if (!parsed.ok) return no(parsed.error);
  const edl = parsed.edl;
  const caption = line(input.caption, 2200);
  const title = line(input.title, 100);
  const errors: string[] = [];
  if (!caption) errors.push("Write a caption.");
  if (!title) errors.push("Write a YouTube title.");
  const redoId = input.redoId == null ? null : isUuid(input.redoId) ? input.redoId.toLowerCase() : "";
  let replaces: string | null = null;
  if (redoId === "") return no("That redo request doesn't exist.");
  if (redoId) {
    const { rows } = await db.query(`select a.replaces from auto_edits a where a.id = $1 and ${REDO_OPEN_SQL}`, [redoId]);
    if (!rows[0]) return no("That redo isn't waiting any more.");
    replaces = String(rows[0].replaces);
  }
  const fixOf = input.fixOf == null ? null : isUuid(input.fixOf) ? input.fixOf.toLowerCase() : "";
  if (fixOf !== null) {
    if (redoId || input.variantOf != null) return no("fixOf stands alone: leave redoId and variantOf out.");
    if (!fixOf || !(await stillWaiting(db, fixOf))) return no("fixOf: that edit isn't waiting in Review any more, or he sent it back himself (then use its redoId).");
    replaces = fixOf;
  }
  const variantOf = input.variantOf == null ? null : isUuid(input.variantOf) ? input.variantOf.toLowerCase() : "";
  if (variantOf !== null) {
    if (redoId) return no("A redo already knows which video it belongs to: leave variantOf out.");
    const { rows } = variantOf ? await db.query(`select 1 from auto_edits a join media r on r.id = a.result_media_id where a.id = $1 and a.origin in ('${CLOUD_ORIGIN}','${CLOUD_REDO_ORIGIN}') and a.status = 'done' and r.lifecycle = 'review'`, [variantOf]) : { rows: [] };
    if (!rows[0]) return no("variantOf: that video isn't waiting in Review.");
  }
  let ask: CloudAsk | null = null;
  if (input.askId != null) {
    if (replaces) return no("A redo or a fix already knows what it answers: leave askId out.");
    ask = await getAsk(db, input.askId);
    if (!ask) return no("askId: that request isn't on his list any more.");
  }
  const family = replaces || variantOf ? await familyOf(db, (replaces ?? variantOf)!) : null;
  const skip = family?.ids ?? [];
  if (variantOf && family) {
    if (family.template !== template) errors.push(`Another version keeps the format: ${family.template}.`);
    if (family.live.length >= CLOUD_VERSIONS_MAX) errors.push(`${CLOUD_VERSIONS_MAX} versions of one video are enough.`);
  }
  if (fixOf && family && family.template !== template) errors.push(`A fix keeps the format: ${family.template}.`);
  // A redo may keep the same cuts (only the light, the caption or the title changed).
  if (family?.live.some((v) => v.id !== replaces && sameVideo(edl, v.edl))) errors.push("That's exactly a version he already has. Change the words on screen, the opening or the cut.");

  // The clips: his own, still usable, not already in another edit.
  const seen = onScreen(edl);
  const sourceIds = [...new Set(seen.map((c) => c.mediaId))];
  const takes = new Set(edl.clips.map((c) => c.mediaId));
  const { rows } = await db.query(`select m.id, m.lifecycle, m.duration_s, m.video_type, ${SOURCE_SQL} as usable, ${REUSABLE_SQL} as reusable from media m where m.id = any($1::uuid[])`, [sourceIds]);
  const shown = await shownRanges(db, sourceIds, skip);
  const byId = new Map((rows as Array<Record<string, unknown>>).map((r) => [String(r.id), r]));
  const recap = template === "split-breakdown";
  // A used raw take may give more talking shorts, from footage nothing has shown yet. Every other template keeps its rule.
  const more = template === "talking" ? (rows as Array<Record<string, unknown>>).filter((r) => r.reusable === true).map((r) => String(r.id)) : [];
  const earlier = await earlierRanges(db, more, skip);
  const durations = new Map<string, number>();
  const notes = await getClipNotes(db);
  const warnings: string[] = [];
  // What he picked himself: his choice wins over what's usually free to use. Only a clip set aside (a place, a stranger) stays out.
  const wanted = ask ?? (family ? await askOf(db, family.ids) : null);
  const remakeOf = wanted?.remake?.mediaId ?? family?.remakeOf ?? null;
  const tries = remakeOf ? (await Promise.all((await earlierTries(db, remakeOf)).map((id) => madeFrom(db, id)))).filter((t) => t !== null) : [];
  const again = new Set(tries.flatMap((t) => t.sourceIds));
  const picked = (id: string) => (wanted?.clipIds.includes(id) || again.has(id) ? warnings : errors);
  for (const id of sourceIds) {
    const r = byId.get(id);
    const tag = id.slice(0, 8);
    // A redo may keep its own clips, whatever a session noted about them since.
    const kind = family?.sources.includes(id) ? null : notes[id]?.kind;
    if (kind === "finished") picked(id).push(`Clip ${tag} is a finished video of his: learn from it, cut from his footage.`);
    if (kind === "skip") errors.push(`Clip ${tag} was set aside: ${notes[id]!.text}`);
    if (!r || r.usable !== true) errors.push(`Clip ${tag} can't be used (gone, a style example, or a finished edit).`);
    else if (more.includes(id)) {
      if (seen.some((c) => c.mediaId === id && (earlier.get(id) ?? []).some(([a, b]) => Math.min(b, c.outS) - Math.max(a, c.inS) > TOUCH_S))) picked(id).push(`Clip ${tag}: an earlier video already shows part of that. Cut footage nothing has used yet.`);
    } else if (!(recap || family?.sources.includes(id) ? ["new", "ready", "used"] : ["new", "ready"]).includes(String(r.lifecycle))) (r.lifecycle === "archived" ? errors : picked(id)).push(`Clip ${tag} is ${String(r.lifecycle)}, so it can't be used.`);
    else if (!recap && seen.some((c) => c.mediaId === id && (shown.get(id) ?? []).some(([a, b]) => Math.min(b, c.outS) - Math.max(a, c.inS) > 1))) picked(id).push(`Clip ${tag}: another edit already shows that part. Cut a different one.`);
    const speaks = videoType === "yap" || videoType === "trading";
    const t = r?.video_type as string | null | undefined;
    // A cover may show anything of his: the chart, or the set he's talking about.
    if (t && takes.has(id) && (t === "yap" || t === "trading") !== speaks) picked(id).push(`Clip ${tag} is marked ${t}, not ${videoType}.`);
    const d = num(r?.duration_s);
    if (d) durations.set(id, d);
  }
  const report = checkCloudEdit({ template, videoType, edl }, durations, { asked: redoId !== null || wanted !== null });
  errors.push(...report.errors);
  warnings.push(...report.warnings);

  // A new try isn't held against its own earlier versions: those never went out.
  const repeat = remakeProblem(edl, tries.flatMap((t) => (t.edl && !family?.media.includes(t.mediaId) ? [t.edl] : [])));
  if (repeat) errors.push(repeat);

  // The words: voice.md and the location boundary, on the caption, the title and everything on screen.
  if (caption) for (const m of lint(caption, "caption")) errors.push(`Caption: ${m}.`);
  if (caption && hashtagProblem(caption)) errors.push(`Caption: ${hashtagProblem(caption)}.`);
  if (title) for (const m of lint(title, "title")) errors.push(`Title: ${m}.`);
  if (videoType === "workout" || videoType === "physique") for (const [what, t] of [["Caption", caption], ["Title", title]] as const) if (t && mentionsWeight(t)) errors.push(`${what}: never the weight. Talk about the reps, or going to failure.`);
  for (const t of edl.texts) for (const m of lint(t.text.replace(/\n/g, " "), "hook")) errors.push(`Text "${t.text.replace(/\n/g, " ").slice(0, 30)}": ${m}.`);
  if (edl.captions) for (const m of lint(edl.captions.words.map((w) => w[0]).join(" "), "speech")) errors.push(`Captions: ${m}.`);
  const note = line(input.note, 300);
  if (note) for (const m of lint(note, "hook")) errors.push(`Note: ${m}.`);

  // Repeats: the same words again within a month read as a template, not as him. A version that a newer one has replaced
  // never went out, so its words are free again (that newer one still counts, unless it's the one being replaced now).
  const recent = await db.query(
    `select caption, title, edl->'texts'->0->>'text' as hook, template, id from auto_edits
      where origin in ('${CLOUD_ORIGIN}','${CLOUD_REDO_ORIGIN}') and status in ('running','done') and not (id = any($1::uuid[])) and (replaces is null or not (replaces = any($1::uuid[]))) and requested_at > now() - interval '30 days'
        and not exists (select 1 from auto_edits n join media old on old.id = auto_edits.result_media_id where n.replaces = auto_edits.id and n.status = 'done' and old.lifecycle = 'archived')`,
    [skip],
  );
  const same = (a: unknown, b: string | null | undefined) => !!b && typeof a === "string" && a.trim().toLowerCase() === b.trim().toLowerCase();
  if ((recent.rows as Array<Record<string, unknown>>).some((r) => same(r.caption, caption))) errors.push("That caption was already used this month.");
  if ((recent.rows as Array<Record<string, unknown>>).some((r) => same(r.title, title))) errors.push("That title was already used this month.");
  const hook = edl.texts[0]?.text;
  if ((recent.rows as Array<Record<string, unknown>>).some((r) => same(r.hook, hook))) (template === "talking" ? errors : warnings).push("The first words on screen were already used this month.");
  if (edl.sound) {
    const s = await db.query(`select 1 from sounds where id = $1 and archived_at is null`, [edl.sound.soundId]);
    if (!s.rows[0]) errors.push("That sound isn't in Sounds.");
    const misfit = soundMisfit((await getSoundNotes(db))[edl.sound.soundId]?.use, videoType === "yap" || videoType === "trading");
    if (misfit) errors.push(misfit);
  }
  if (errors.length) return { ok: false, errors: [...new Set(errors)] };
  return { ok: true, edit: { template, videoType, edl, sourceIds, caption: caption!, title: title!, note, redoId, askId: ask?.id ?? null, variantOf, fixOf, bench: parseBench(input.bench), remakeOf, durationS: outputDuration(edl) }, warnings };
}

/** Records a checked edit against its open upload ('running' until the worker files the video in Review). */
const infoRow = (e: CheckedCloudEdit) => (e.bench || e.remakeOf ? JSON.stringify({ ...(e.bench ? { bench: e.bench } : {}), ...(e.remakeOf ? { remakeOf: e.remakeOf } : {}) }) : null);

export async function openCloudEdit(db: AutoEditDb, e: CheckedCloudEdit, uploadId: string): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  if (!e.redoId) {
    const n = await db.query(`select count(*)::int as n from auto_edits a left join media m on m.id = a.result_media_id where a.origin in ('${CLOUD_ORIGIN}','${CLOUD_REDO_ORIGIN}') and (a.status = 'running' or (a.status = 'done' and m.lifecycle = 'review'))`);
    if (!e.fixOf && !e.askId && Number(n.rows[0]?.n ?? 0) >= CLOUD_REVIEW_MAX) return { ok: false, error: `${CLOUD_REVIEW_MAX} edits already wait in Review. Let the creator catch up first.` };
    const family = e.variantOf ? await familyOf(db, e.variantOf) : null;
    let options: string | null = null;
    if (family) {
      const taken = family.live.map((v) => v.version);
      options = JSON.stringify({ family: family.root, version: ["A", "B", "C", "D"].find((v) => !taken.includes(v)) ?? "D" });
      // The first one becomes "A" (and so does a redo of it that's waiting).
      await db.query(`update auto_edits set template_options = jsonb_build_object('family', $2::text, 'version', 'A') where (id = $1 or replaces = $1) and template_options is null`, [e.variantOf, family.root]);
    }
    const ins = await db.query(
      `insert into auto_edits (video_type, source_ids, style, seed, status, origin, started_at, template, edl, caption, title, note, upload_id, template_options, replaces, template_info)
       values ($1, $2::uuid[], '{}'::jsonb, 1, 'running', '${CLOUD_ORIGIN}', now(), $3, $4::jsonb, $5, $6, $7, $8, coalesce($9::jsonb, (select template_options from auto_edits where id = $10::uuid)), $10::uuid, $11::jsonb) returning id`,
      [e.videoType, e.sourceIds, e.template, JSON.stringify(e.edl), e.caption, e.title, e.note, uploadId, options, e.fixOf, infoRow(e)],
    );
    const id = String(ins.rows[0].id);
    await workDone(db, { id: e.askId ?? "own", editId: id, askId: e.askId, style: e.template });
    return { ok: true, id };
  }
  const upd = await db.query(
    `update auto_edits a set status = 'running', started_at = now(), finished_at = null, error = null, video_type = $2, source_ids = $3::uuid[], template = $4, edl = $5::jsonb, caption = $6, title = $7, note = $8, upload_id = $9, template_info = $10::jsonb
      where a.id = $1 and ${REDO_OPEN_SQL} returning a.id`,
    [e.redoId, e.videoType, e.sourceIds, e.template, JSON.stringify(e.edl), e.caption, e.title, e.note, uploadId, infoRow(e)],
  );
  if (upd.rows[0]) await workDone(db, { id: e.redoId, editId: e.redoId, askId: null, style: e.template });
  return upd.rows[0] ? { ok: true, id: String(upd.rows[0].id) } : { ok: false, error: "That redo isn't waiting any more." };
}

// ---------- Ingest (worker) ----------

export interface CloudUpload {
  id: string;
  videoType: CloudVideoType;
  template: CloudTemplate;
  edl: Edl;
  replaces: string | null;
  /** Claude's own correction of an edit he hasn't seen yet (fixOf), not a Redo he asked for. */
  fix: boolean;
  first: { id: string; pillar: string | null; capturedAt: string | null };
}

/** The cloud edit an upload carries, or null (an ordinary upload). Throws nothing; a broken row reads as null. */
export async function cloudEditForUpload(db: AutoEditDb, uploadId: string): Promise<CloudUpload | null> {
  const { rows } = await db.query(
    `select a.id, a.video_type, a.template, a.edl, a.replaces, a.origin, m.id as first_id, m.pillar, m.captured_at
       from auto_edits a left join media m on m.id = (a.edl->'clips'->0->>'mediaId')::uuid where a.upload_id = $1 and a.status = 'running'`,
    [uploadId],
  );
  const r = rows[0] as Record<string, unknown> | undefined;
  const p = r ? parseEdl(r.edl) : null;
  if (!r || !p?.ok || !r.first_id) return null;
  return {
    id: String(r.id),
    videoType: r.video_type as CloudVideoType,
    template: r.template as CloudTemplate,
    edl: p.edl,
    replaces: r.replaces ? String(r.replaces) : null,
    fix: !!r.replaces && r.origin === CLOUD_ORIGIN,
    first: { id: String(r.first_id), pillar: (r.pillar as string | null) ?? null, capturedAt: iso(r.captured_at) },
  };
}

/** True when this upload belongs to a cloud edit in any state: such a file is never filed as an ordinary clip. */
export async function isCloudUpload(db: AutoEditDb, uploadId: string): Promise<boolean> {
  return (await db.query(`select 1 from auto_edits where upload_id = $1`, [uploadId])).rows.length > 0;
}

/**
 * Inside the transaction that inserted the media row: links the edit (media_edits, so Studio opens it and its clips
 * become used once posted), closes the request, and archives the video a Redo replaces. Throws when it can't.
 */
export async function finishCloudEdit(q: AutoEditDb, e: CloudUpload, mediaId: string, inserted: boolean): Promise<void> {
  // His own decision goes first: approved, sent back or discarded while the correction was on its way = nothing changes.
  if (e.fix && !(await stillWaiting(q, e.replaces!, true))) throw new CloudEditError("He already decided on the video this was meant to replace. Nothing was changed.");
  if (!inserted) {
    // The very same file as an edit he discarded: back to Review. Anything else with these bytes stays as it is.
    const back = await q.query(
      `update media set lifecycle = 'review', lifecycle_at = now(), updated_at = now()
        where id = $1 and lifecycle = 'archived' and example_for is null and exists (select 1 from auto_edits a where a.result_media_id = media.id) returning id`,
      [mediaId],
    );
    if (!back.rows[0]) throw new CloudEditError("This exact video is already in the library.");
  }
  await q.query(
    `insert into media_edits (kind, source_media_id, sound_id, params, status, result_media_id, requested_at, started_at, finished_at)
     values ('auto', $1, $2, $3::jsonb, 'done', $4, now(), now(), now())`,
    [e.first.id, e.edl.sound?.soundId ?? null, JSON.stringify(e.edl), mediaId],
  );
  const done = await q.query(`update auto_edits set status = 'done', finished_at = now(), result_media_id = $2, error = null where id = $1 and status = 'running' returning id, title`, [e.id, mediaId]);
  if (!done.rows[0]) throw new CloudEditError("The edit was closed while it was being filed. Hand it in again.");
  await raiseEditReady(q, String(done.rows[0].title ?? ""), e.fix ? "fix" : e.replaces ? "redo" : "new");
  if (e.replaces)
    await q.query(
      `update media set lifecycle = 'archived', lifecycle_at = now(), updated_at = now()
        where id = (select result_media_id from auto_edits where id = $1) and id <> $2 and lifecycle = 'review'`,
      [e.replaces, mediaId],
    );
}

export class CloudEditError extends Error {}

/** The upload failed or was cancelled: the edit says why (a Redo stays open for the next session). */
export async function failCloudEdit(db: AutoEditDb, uploadId: string, reason: string): Promise<void> {
  await db.query(`update auto_edits set status = 'failed', finished_at = now(), error = $2 where upload_id = $1 and status = 'running'`, [uploadId, reason.slice(0, 300)]);
}

// ---------- What the creator said ----------

/** auto_edits.feedback holds this much; a longer (dictated) note is kept whole in feedback_parsed.words. */
const FEEDBACK_COLUMN_MAX = 500;

export type CloudRedoResult = { ok: true; id: string; existing: boolean; remembered: boolean } | { ok: false; error: string };

/**
 * Redo on a video Claude made: files the creator's words as a request for the next session. null = not a cloud edit
 * (the caller redoes it the usual way). The old video stays in Review until the new one is there.
 */
export async function requestCloudRedo(db: AutoEditDb, mediaId: string, fb: { feedback: string; chips: readonly string[]; chipLabels: readonly string[]; remember: boolean }): Promise<CloudRedoResult | null> {
  if (!isUuid(mediaId)) return null;
  const { rows } = await db.query(
    `select a.id, a.video_type, a.source_ids, a.template, a.template_options, a.origin, a.title, m.lifecycle from auto_edits a join media m on m.id = a.result_media_id
      where a.result_media_id = $1 and a.status = 'done' order by a.finished_at desc nulls last limit 1`,
    [mediaId],
  );
  const a = rows[0] as { id: string; video_type: string; source_ids: string[]; template: string; template_options: unknown; origin: string; title: string | null; lifecycle: string } | undefined;
  if (!a || (a.origin !== CLOUD_ORIGIN && a.origin !== CLOUD_REDO_ORIGIN)) return null;
  if (a.lifecycle !== "review") return { ok: false, error: `This video is ${a.lifecycle} now, so it can't be redone.` };
  // Claude's own correction on its way (fixOf) isn't an answer to his words: they count, and that correction is dropped.
  const open = await db.query(`select id, feedback_parsed->>'cant' as cant from auto_edits where replaces = $1 and status in ('queued','running') and origin <> '${CLOUD_ORIGIN}' limit 1`, [a.id]);
  // Claude couldn't make the last one: his new words take its place.
  if (open.rows[0]?.cant) await endRedos(db, mediaId, "You sent it back again.");
  else if (open.rows[0]) return { ok: true, id: String(open.rows[0].id), existing: true, remembered: false };
  const text = fb.feedback.trim();
  const ins = await db.query(
    `insert into auto_edits (video_type, source_ids, style, seed, origin, replaces, feedback, feedback_parsed, template, template_options)
     values ($1, $2::uuid[], '{}'::jsonb, 1, '${CLOUD_REDO_ORIGIN}', $3, $4, $5::jsonb, $6, $7::jsonb) returning id`,
    [a.video_type, a.source_ids, a.id, text.slice(0, FEEDBACK_COLUMN_MAX) || null, JSON.stringify({ chips: fb.chips, remember: fb.remember, ...(text.length > FEEDBACK_COLUMN_MAX ? { words: text } : {}) }), a.template, a.template_options ? JSON.stringify(a.template_options) : null],
  );
  const id = String(ins.rows[0].id);
  const words = [...fb.chipLabels, ...(text ? [text] : [])].join(". ");
  const remembered = fb.remember && words !== "";
  if (remembered) await addCloudNote(db, { id, text: words, videoType: a.video_type, kind: "redo", about: a.title });
  return { ok: true, id, existing: false, remembered };
}

/** Ends a waiting Redo for good (`cancelled`: it isn't a failure, so nothing lists it as one). */
const endRedos = (db: AutoEditDb, mediaId: string, why: string) =>
  db.query(
    `update auto_edits x set status = 'failed', finished_at = now(), error = $2, feedback_parsed = coalesce(x.feedback_parsed, '{}'::jsonb) || '{"cancelled": true}'::jsonb
      where x.origin = '${CLOUD_REDO_ORIGIN}' and x.status in ('queued','failed') and ${REDO_PENDING_SQL("x")} and x.replaces in (select id from auto_edits where result_media_id = $1) returning x.id`,
    [mediaId, why],
  );
/** "Keep this version": the creator takes a waiting Redo back. False = Claude is handing the new one in right now, or it's done. */
export async function cancelCloudRedo(db: AutoEditDb, mediaId: string): Promise<boolean> {
  return isUuid(mediaId) && (await endRedos(db, mediaId, "You kept this version.")).rows.length > 0;
}

/** Claude can't make the new version he asked for, and says why. It leaves the sessions' list; he reads the reason in Review and decides. */
export async function cantRedo(db: AutoEditDb, id: string, why: string, now: Date = new Date()): Promise<boolean> {
  if (!isUuid(id)) return false;
  const at = now.toISOString();
  const { rows } = await db.query(
    `update auto_edits a set feedback_parsed = coalesce(a.feedback_parsed, '{}'::jsonb) || jsonb_build_object('cant', $2::text, 'cantAt', $3::text)
      where a.id = $1 and ${REDO_OPEN_SQL} returning (select o.title from auto_edits o where o.id = a.replaces) as title`,
    [id, why.trim().slice(0, 300), at],
  );
  if (!rows[0]) return false;
  await dropWork(db, id);
  await raiseCantMake(db, String(rows[0].title ?? ""), at);
  return true;
}

/** The creator discarded a video whose Redo was still waiting: nothing left to redo. */
export async function dropCloudRedos(db: AutoEditDb, mediaId: string): Promise<void> {
  if (isUuid(mediaId)) await endRedos(db, mediaId, "You discarded this video, so it won't be redone.");
}

/** Why the creator threw a video away. */
export interface DiscardReason {
  words: string | null;
  chips: string[];
  at: string;
}
/** Keeps the reason with the edit, and for the next session to learn from. Also for videos the app cut itself. */
export async function saveDiscardReason(db: AutoEditDb, mediaId: string, r: { words: string; chips: readonly string[] }): Promise<void> {
  const words = r.words.trim();
  if (!isUuid(mediaId) || (!words && !r.chips.length)) return;
  const reason: DiscardReason = { words: words || null, chips: [...r.chips], at: new Date().toISOString() };
  const { rows } = await db.query(
    `update auto_edits set feedback_parsed = coalesce(feedback_parsed, '{}'::jsonb) || jsonb_build_object('discard', $2::jsonb)
      where id = (select id from auto_edits where result_media_id = $1 and status = 'done' order by finished_at desc nulls last limit 1) returning id, video_type, title`,
    [mediaId, JSON.stringify(reason)],
  );
  const a = (rows[0] ?? { id: mediaId, video_type: null, title: null }) as { id: string; video_type: string | null; title: string | null };
  await addCloudNote(db, { id: a.id, text: [...r.chips, ...(words ? [words] : [])].join(". "), videoType: a.video_type, kind: "discard", about: a.title });
}

export interface CloudRedo {
  redoId: string;
  template: string;
  videoType: string;
  feedback: string | null;
  chips: string[];
  requestedAt: string;
  /** Why the last try failed, if it did. */
  lastError: string | null;
  previous: { edl: Edl | null; caption: string | null; title: string | null; note: string | null };
}
/** A finished edit as a plan again, to change and hand in: of a Redo, the version it was sent back from. */
export interface CloudPlan {
  /** What handing it in again answers: the open Redo, or an edit still waiting in Review. Null = neither. */
  redoId: string | null;
  fixOf: string | null;
  template: string;
  videoType: string;
  caption: string | null;
  title: string | null;
  bench: BenchSettings | null;
  edl: Edl | null;
}
export interface CloudEditView {
  id: string;
  /** The finished video, once it's filed. */
  mediaId: string | null;
  template: string;
  videoType: string;
  title: string | null;
  caption: string | null;
  /** First words on screen. */
  hook: string | null;
  soundId: string | null;
  /** "A", "B"… when there are several versions of this video. */
  version: string | null;
  status: string;
  error: string | null;
  /** What became of it: waiting (Review) | approved | posted | discarded | replaced | null (not filed yet). */
  outcome: string | null;
  feedback: string | null;
  /** Why the creator discarded it, in their words. */
  discardedBecause: string | null;
  at: string;
}
export interface CloudState {
  /** Finished videos waiting: in Review, in Ready, and posts still to go out. */
  queue: { review: number; ready: number; scheduledVideos: number; lastScheduledFor: string | null };
  /** The short rules every edit follows, and what the creator took off that list. */
  rules: CloudRules["rules"];
  rulesRemoved: string[];
  /** The creator's newer words, still to be sorted into rules. */
  notes: CloudNote[];
  redos: CloudRedo[];
  recent: CloudEditView[];
  /** What to study before editing, per format: his own finished videos first. */
  style: StyleSource[];
  /** What came of the videos each editor made. */
  editors: EditorTally[];
}
export interface EditorTally {
  by: "claude" | "app" | "studio";
  made: number;
  posted: number;
  discarded: number;
  last: string | null;
}

/** Finished videos per editor: Claude's, the app's own auto-editor's, Studio's. A version replaced by its Redo counts as discarded. */
async function editorTally(db: AutoEditDb): Promise<EditorTally[]> {
  const { rows } = await db.query(
    `select case when e.kind = 'studio' then 'studio' when a.origin in ('${CLOUD_ORIGIN}','${CLOUD_REDO_ORIGIN}') then 'claude' else 'app' end as by,
            count(*)::int as made, count(*) filter (where m.lifecycle = 'posted')::int as posted, count(*) filter (where m.lifecycle = 'archived')::int as discarded, max(e.finished_at) as last
       from media_edits e join media m on m.id = e.result_media_id left join auto_edits a on a.result_media_id = m.id
      where e.status = 'done' and e.kind in ('studio','auto') group by 1 order by 1`,
  );
  return (rows as Array<Record<string, any>>).map((r) => ({ by: r.by, made: Number(r.made), posted: Number(r.posted), discarded: Number(r.discarded), last: iso(r.last) }));
}

const VIEW_SQL = `select a.id, a.result_media_id, a.template, a.video_type, a.title, a.caption, a.edl, a.template_options->>'version' as version, a.status, a.error, coalesce(a.feedback_parsed->>'words', a.feedback) as feedback, a.feedback_parsed->'discard' as discard, a.requested_at, m.lifecycle,
    exists (select 1 from auto_edits n where n.replaces = a.id and n.status = 'done') as replaced
  from auto_edits a left join media m on m.id = a.result_media_id`;
const OUTCOME: Record<string, string> = { review: "waiting", ready: "approved", scheduled: "approved", posted: "posted", archived: "discarded" };
const view = (r: Record<string, any>): CloudEditView => ({
  id: String(r.id),
  mediaId: r.result_media_id ? String(r.result_media_id) : null,
  template: String(r.template),
  videoType: String(r.video_type),
  title: r.title ?? null,
  caption: r.caption ?? null,
  hook: r.edl?.texts?.[0]?.text ?? null,
  soundId: r.edl?.sound?.soundId ?? null,
  version: r.version ?? null,
  status: String(r.status),
  error: r.error ?? null,
  outcome: r.lifecycle ? (r.replaced && r.lifecycle === "archived" ? "replaced" : (OUTCOME[r.lifecycle] ?? r.lifecycle)) : null,
  feedback: r.feedback ?? null,
  discardedBecause: r.discard ? [...(Array.isArray(r.discard.chips) ? r.discard.chips.map(String) : []), ...(r.discard.words ? [String(r.discard.words)] : [])].join(". ") || null : null,
  at: iso(r.requested_at)!,
});

/** What a session reads first: how full the queue is, the notes, the redos to do, and what became of its edits. */
export async function cloudState(db: AutoEditDb): Promise<CloudState> {
  const q = (
    await db.query(
      `select (select count(*)::int from media m where m.role = 'final' and m.lifecycle = 'review' and m.status <> 'archived' and not ${SENT_BACK_SQL("m")}) as review,
              (select count(*)::int from media where role = 'final' and lifecycle = 'ready' and status <> 'archived') as ready,
              (select count(distinct media_id)::int from batch_items where status in ('approved','queued') and scheduled_for > now()) as scheduled,
              (select max(scheduled_for) from batch_items where status in ('approved','queued')) as last`,
    )
  ).rows[0];
  const redos = await db.query(
    `select a.id, a.template, a.video_type, a.feedback, a.feedback_parsed, a.requested_at, a.error, o.edl, o.caption, o.title, o.note
       from auto_edits a join auto_edits o on o.id = a.replaces where ${REDO_OPEN_SQL} and a.feedback_parsed->>'cant' is null order by a.requested_at limit 20`,
  );
  const recent = await db.query(`${VIEW_SQL} where a.origin in ('${CLOUD_ORIGIN}','${CLOUD_REDO_ORIGIN}') and a.status <> 'queued' and a.feedback_parsed->>'cancelled' is null order by a.requested_at desc limit 40`);
  const memory = await getCloudRules(db);
  return {
    queue: { review: Number(q.review), ready: Number(q.ready), scheduledVideos: Number(q.scheduled), lastScheduledFor: iso(q.last) },
    rules: memory.rules,
    rulesRemoved: memory.removed.map((r) => r.text),
    notes: await getCloudNotes(db),
    redos: (redos.rows as Array<Record<string, any>>).map((r) => {
      const p = r.edl ? parseEdl(r.edl) : null;
      return {
        redoId: String(r.id),
        template: String(r.template),
        videoType: String(r.video_type),
        feedback: r.feedback_parsed?.words ?? r.feedback ?? null,
        chips: Array.isArray(r.feedback_parsed?.chips) ? r.feedback_parsed.chips.map(String) : [],
        requestedAt: iso(r.requested_at)!,
        lastError: r.error ?? null,
        previous: { edl: p?.ok ? p.edl : null, caption: r.caption ?? null, title: r.title ?? null, note: r.note ?? null },
      };
    }),
    recent: (recent.rows as Array<Record<string, any>>).map(view),
    style: await styleSources(db),
    editors: await editorTally(db),
  };
}

/** One edit's status after hand-in. */
export async function cloudEditStatus(db: AutoEditDb, id: string): Promise<CloudEditView | null> {
  if (!isUuid(id)) return null;
  const { rows } = await db.query(`${VIEW_SQL} where a.id = $1 and a.origin in ('${CLOUD_ORIGIN}','${CLOUD_REDO_ORIGIN}')`, [id]);
  return rows[0] ? view(rows[0]) : null;
}

/** The plan behind an edit of Claude's, or behind a Redo that waits (`id` = either). */
export async function cloudPlan(db: AutoEditDb, id: string): Promise<CloudPlan | null> {
  if (!isUuid(id)) return null;
  const { rows } = await db.query(
    `select p.id, p.template, p.video_type, p.caption, p.title, p.edl, p.template_info->'bench' as bench, a.id = p.id as own, ${REDO_OPEN_SQL} as redo_open
       from auto_edits a join auto_edits p on p.id = case when a.origin = '${CLOUD_REDO_ORIGIN}' and a.status in ('queued','failed') then a.replaces else a.id end
      where a.id = $1 and p.origin in ('${CLOUD_ORIGIN}','${CLOUD_REDO_ORIGIN}')`,
    [id],
  );
  const r = rows[0] as Record<string, any> | undefined;
  if (!r) return null;
  const p = r.edl ? parseEdl(r.edl) : null;
  return {
    redoId: r.redo_open ? id.toLowerCase() : null,
    fixOf: r.own && (await stillWaiting(db, String(r.id))) ? String(r.id) : null,
    template: String(r.template),
    videoType: String(r.video_type),
    caption: r.caption ?? null,
    title: r.title ?? null,
    bench: parseBench(r.bench),
    edl: p?.ok ? p.edl : null,
  };
}

/** The open upload behind an edit the session is still sending. */
export async function cloudUploadId(db: AutoEditDb, id: string): Promise<string | null> {
  if (!isUuid(id)) return null;
  const { rows } = await db.query(`select upload_id from auto_edits where id = $1 and status = 'running' and origin in ('${CLOUD_ORIGIN}','${CLOUD_REDO_ORIGIN}')`, [id]);
  return rows[0]?.upload_id ? String(rows[0].upload_id) : null;
}
