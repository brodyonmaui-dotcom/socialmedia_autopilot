/**
 * Auto-edit sessions (F27). The pool = raw gym clips nobody edited yet; it's grouped into recording sessions and
 * auto-pick turns sessions into edit requests: one workout edit per session with ≥ 4 clips, one physique edit per
 * physique clip. Pure grouping + one db helper (an AutoEditDb, so the web's server actions and the worker share it).
 * No node:* imports: the web may deep-import `@autopilot/media/src/sessions.js`.
 *
 * F33 templates: a clip held by an edit only blocks other edits of the SAME template (a day breakdown and a gym edit
 * may show the same set), and a split breakdown (a recap of the last days) may also use clips that are already
 * `used` (posted in another edit). Every other template needs unsorted (`new`) clips as before.
 */
import { NOT_EXAMPLE_SQL } from "@autopilot/core";
import type { EditTemplate } from "./template-settings.js";

/** Minimal db shape (a pg Pool/client works). */
export interface AutoEditDb {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

export interface PoolClip {
  mediaId: string;
  /** workout | physique (the pool only holds typed clips; null is treated as workout by autoPickRequests); F33 talking: yap | trading. */
  videoType: "workout" | "physique" | "yap" | "trading" | null;
  /** Recording time (ISO): when the clip was captured, else when it was added. */
  recordedAt: string;
  name: string | null;
  folder: string | null;
  durationS: number | null;
  posterKey: string | null;
  /** raw take or finished video (F33: a finished full log can be a day breakdown on its own). */
  role?: "raw" | "final" | null;
}

export interface Session {
  /** Stable id: "folder:<name>" or "day:<YYYY-MM-DD>:<n>". */
  key: string;
  /** Creator-local day of the first clip (YYYY-MM-DD). */
  day: string;
  folder: string | null;
  /** In recording order. */
  clips: PoolClip[];
}

export interface AutoPickRequest {
  videoType: "workout" | "physique";
  sourceIds: string[];
  sessionKey: string;
}

/** A gap longer than this starts a new session. */
export const SESSION_GAP_H = 3;
/** A session needs this many workout clips for a workout edit. */
export const MIN_WORKOUT_CLIPS = 4;

/** YYYY-MM-DD in the zone (TZ_CREATOR, from .env; never stored); UTC when absent or unknown. Pure. */
export function localDay(iso: string, timeZone?: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "0000-00-00";
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: timeZone || "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
  } catch {
    return d.toISOString().slice(0, 10);
  }
}

const naturalCmp = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true, sensitivity: "base" });
const byRecording = (a: PoolClip, b: PoolClip) => Date.parse(a.recordedAt) - Date.parse(b.recordedAt) || naturalCmp(a.name ?? "", b.name ?? "") || a.mediaId.localeCompare(b.mediaId);

/**
 * Groups the pool into sessions (pure): a clip with a folder joins its folder's session (folder wins); the rest
 * group by creator-local capture day, and a gap over 3 h starts a new session. Newest session first.
 */
export function groupSessions(clips: readonly PoolClip[], opts: { timeZone?: string; gapH?: number } = {}): Session[] {
  const gapMs = (opts.gapH ?? SESSION_GAP_H) * 3_600_000;
  const sorted = [...clips].sort(byRecording);
  const out: Session[] = [];
  const byFolder = new Map<string, Session>();
  let open = null as Session | null;
  let lastT = -Infinity;
  const counts = new Map<string, number>();
  for (const c of sorted) {
    const day = localDay(c.recordedAt, opts.timeZone);
    const folder = c.folder?.trim() || null;
    if (folder) {
      let s = byFolder.get(folder);
      if (!s) {
        s = { key: `folder:${folder}`, day, folder, clips: [] };
        byFolder.set(folder, s);
        out.push(s);
      }
      s.clips.push(c);
      continue;
    }
    const t = Date.parse(c.recordedAt);
    if (!open || open.day !== day || t - lastT > gapMs) {
      const n: number = (counts.get(day) ?? 0) + 1;
      counts.set(day, n);
      open = { key: `day:${day}:${n}`, day, folder: null, clips: [] };
      out.push(open);
    }
    open.clips.push(c);
    lastT = t;
  }
  const lastAt = (s: Session) => Math.max(...s.clips.map((c) => Date.parse(c.recordedAt)));
  return out.sort((a, b) => lastAt(b) - lastAt(a) || a.key.localeCompare(b.key));
}

/**
 * Edit requests from sessions (pure), newest session first: per session one workout edit from its first
 * `workoutMaxClips` workout clips (when it has ≥ 4), and one physique edit per physique clip. At most `limit`.
 */
export function autoPickRequests(sessions: readonly Session[], opts: { workoutMaxClips: number; limit: number; minWorkoutClips?: number }): AutoPickRequest[] {
  const out: AutoPickRequest[] = [];
  const min = opts.minWorkoutClips ?? MIN_WORKOUT_CLIPS;
  for (const s of sessions) {
    if (out.length >= opts.limit) break;
    const workout = s.clips.filter((c) => c.videoType !== "physique");
    if (workout.length >= min) out.push({ videoType: "workout", sourceIds: workout.slice(0, Math.max(1, opts.workoutMaxClips)).map((c) => c.mediaId), sessionKey: s.key });
    for (const p of s.clips.filter((c) => c.videoType === "physique")) {
      if (out.length >= opts.limit) break;
      out.push({ videoType: "physique", sourceIds: [p.mediaId], sessionKey: s.key });
    }
  }
  return out.slice(0, opts.limit);
}

/** Clips hidden from the library (a touch-up copy, or an original replaced by a kept fix): never sources. */
const HIDDEN_SQL = `(
  exists (select 1 from media_fixes hf where hf.fixed_media_id = m.id and hf.status in ('queued','running','done','discarded','failed'))
  or exists (select 1 from media_fixes hk where hk.media_id = m.id and hk.status = 'kept')
)`;

/**
 * Which clips may be auto-edit footage (pool, explicit "Pick clips", and the job's re-check), SQL and pure mirror:
 * still unsorted (lifecycle 'new') AND either a raw take, or a finished clip the creator explicitly typed Workout or
 * Physique. Never a clip filed ready, scheduled, posted, used or archived, and never a pillar-only guess (0019
 * backfilled every older clip as role 'final', so "final + new + pillar gym" is not enough).
 */
export const AUTO_EDIT_SOURCE_SQL = (a = "m") => `(${a}.lifecycle = 'new' and (${a}.role = 'raw' or (${a}.role = 'final' and ${a}.video_type in ('workout','physique'))) and ${NOT_EXAMPLE_SQL(a)})`;

/** The lifecycles a template's sources may have: a split breakdown also recaps clips already posted in another edit. */
export const templateSourceLifecycles = (template: EditTemplate = "montage"): readonly string[] => (template === "split-breakdown" ? ["new", "used"] : ["new"]);

/** AUTO_EDIT_SOURCE_SQL per template (F33). The template is one of the fixed ids, never user text. */
export const autoEditSourceSql = (a = "m", template: EditTemplate = "montage"): string =>
  template === "split-breakdown"
    ? `(${a}.lifecycle in ('new','used') and (${a}.role = 'raw' or (${a}.role = 'final' and ${a}.video_type in ('workout','physique'))) and ${NOT_EXAMPLE_SQL(a)})`
    : template === "talking"
      ? `(${a}.lifecycle = 'new' and ${a}.role in ('raw','final') and ${a}.video_type in ('yap','trading') and ${NOT_EXAMPLE_SQL(a)})`
      : AUTO_EDIT_SOURCE_SQL(a);

export function isAutoEditSource(c: { role: unknown; lifecycle: unknown; videoType: unknown; exampleFor?: unknown }, template: EditTemplate = "montage"): boolean {
  if (c.exampleFor != null && c.exampleFor !== "") return false; // another creator's video: never footage
  if (!templateSourceLifecycles(template).includes(String(c.lifecycle))) return false;
  if (template === "talking") return (c.role === "raw" || c.role === "final") && (c.videoType === "yap" || c.videoType === "trading");
  return c.role === "raw" || (c.role === "final" && (c.videoType === "workout" || c.videoType === "physique"));
}

/**
 * The pool (SQL): AUTO_EDIT_SOURCE_SQL clips typed workout/physique (auto-pick never guesses a type); a clean
 * file; not an example video; not itself an edit (Studio, reel, auto); and not a source of a non-failed auto edit
 * whose result isn't archived (queued and running edits hold their sources too).
 */
export const autoEditPoolSql = (template: EditTemplate = "montage"): string => `select m.id, m.video_type, m.pillar, coalesce(m.captured_at, m.created_at) as recorded_at, m.source_path,
       m.folder, m.duration_s, m.poster_key, m.lifecycle, m.role
  from media m
 where ${autoEditSourceSql("m", template)}
   and m.video_type in (${template === "talking" ? "'yap','trading'" : "'workout','physique'"})
   and m.status <> 'archived' and coalesce(m.r2_key, '') <> ''
   and ${NOT_EXAMPLE_SQL("m")}
   and not exists (select 1 from media_edits e where e.result_media_id = m.id)
   and not ${HIDDEN_SQL}
   and not exists (select 1 from auto_edits a left join media r on r.id = a.result_media_id
                    where m.id = any(a.source_ids) and a.status <> 'failed' and (r.id is null or r.lifecycle <> 'archived')
                      and a.template = '${(["montage", "gym-edit", "day-breakdown", "split-breakdown", "talking"] as const).includes(template) ? template : "montage"}')`;
export const AUTO_EDIT_POOL_SQL = autoEditPoolSql("montage");

const fileName = (p: unknown) => (typeof p === "string" ? p.split(/[\\/]/).pop() || null : null);

export function poolClipFromRow(r: Record<string, unknown>): PoolClip {
  const d = Number(r.duration_s);
  const at = r.recorded_at instanceof Date ? r.recorded_at.toISOString() : new Date(String(r.recorded_at)).toISOString();
  return {
    mediaId: String(r.id),
    videoType: r.video_type === "workout" || r.video_type === "physique" || r.video_type === "yap" || r.video_type === "trading" ? r.video_type : null,
    recordedAt: at,
    name: fileName(r.source_path),
    folder: typeof r.folder === "string" ? r.folder : null,
    durationS: Number.isFinite(d) && d > 0 ? d : null,
    posterKey: typeof r.poster_key === "string" ? r.poster_key : null,
    role: r.role === "raw" || r.role === "final" ? r.role : null,
  };
}

/**
 * Every clip in the pool (recording order) for a template (default the F27 montage). `onlyIds` narrows it (tests,
 * "Pick clips"). F33 bounds, applied in SQL before anything heavy is read: `since` = recorded at or after it,
 * `newest` = only the newest N by recording time.
 */
export async function loadAutoEditPool(db: AutoEditDb, opts: { onlyIds?: string[]; template?: EditTemplate; since?: Date | null; newest?: number | null } = {}): Promise<PoolClip[]> {
  const only = opts.onlyIds ?? null;
  const since = opts.since ? opts.since.toISOString() : null;
  const newest = opts.newest != null && opts.newest > 0 ? Math.floor(opts.newest) : null;
  const { rows } = await db.query(
    `select * from (${autoEditPoolSql(opts.template ?? "montage")} and ($1::uuid[] is null or m.id = any($1::uuid[]))
        and ($2::timestamptz is null or coalesce(m.captured_at, m.created_at) >= $2::timestamptz)
      order by recorded_at desc, m.source_path desc, m.id desc limit $3) p
     order by recorded_at, source_path, id`,
    [only, since, newest],
  );
  return (rows as Array<Record<string, unknown>>).map(poolClipFromRow);
}
