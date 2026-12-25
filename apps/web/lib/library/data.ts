/**
 * Library data layer (server only). Loaders read; the mutations only change labels (folders): nothing is
 * ever deleted, no file is touched, and nothing here publishes. (The Touch-up "Fix it" screens were removed in
 * S1.5; the media_fixes / touchup_dismissals tables stay, and the predicates below still read them.)
 */
import { checkFolderLabel, isLifecycle, isMediaRole, isVideoType, NOT_EXAMPLE_SQL, plausibleCapturedAt, type Lifecycle, type MediaRole, type Platform, type VideoType } from "@autopilot/core";
import type { Pool } from "pg";
import { mediaLabel } from "../batches/pg-store.js";
import { flaggedIssues, focusHref, infoTags, issuesOf } from "./qa-issues.js";

export type Db = Pick<Pool, "query">;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s: unknown): s is string => typeof s === "string" && UUID.test(s);

/** Media rows the library hides: a fixed copy waiting for a decision (or rejected), and an original whose fix was kept. */
const HIDDEN = `(
  exists (select 1 from media_fixes hf where hf.fixed_media_id = m.id and hf.status in ('queued','running','done','discarded','failed'))
  or exists (select 1 from media_fixes hk where hk.media_id = m.id and hk.status = 'kept')
  or (m.lifecycle = 'archived' and m.r2_key is null and ${NOT_EXAMPLE_SQL("m")})
)`;

// ---------- Library ----------

export interface LibraryQuery {
  q?: string;
  pillar?: string;
  /** An info-tag code (e.g. "no-sound"), or "flagged" for clips with open fix issues. */
  tag?: string;
  /** Only clips with no video type yet (video_type is null): the "No type" chip. */
  noType?: boolean;
  cursor?: string | null;
  /** Media id from `?focus=`: returned first when it exists. */
  focus?: string | null;
  limit?: number;
  /** Lifecycle chip (default "all" here; the page defaults to "ready"). */
  status?: LibraryStatus;
  sort?: LibrarySort;
  /** Used for the per-platform "scheduled" marks (which upcoming item to show). */
  now?: Date;
}

/** The Library's filter chips, read from the clip lifecycle (migration 0019): unsorted = new, raw = raw takes not yet used. */
export type LibraryStatus = "unsorted" | "ready" | "scheduled" | "posted" | "archived" | "raw" | "examples" | "all";
export const LIBRARY_STATUSES: readonly LibraryStatus[] = ["unsorted", "ready", "scheduled", "posted", "archived", "raw", "examples", "all"];
export type LibrarySort = "newest" | "oldest" | "longest" | "shortest";
export const LIBRARY_SORTS: readonly LibrarySort[] = ["newest", "oldest", "longest", "shortest"];

/** The platforms the library shows marks for (Snapchat is hand-off, not scheduled from here). */
export const MARK_PLATFORMS = ["instagram", "youtube", "tiktok"] as const satisfies readonly Platform[];
export type PlatformMark = { kind: "posted" } | { kind: "scheduled"; at: string | null };
export type PlatformMarks = Partial<Record<(typeof MARK_PLATFORMS)[number], PlatformMark>>;

export interface LibraryClip {
  mediaId: string;
  label: string;
  durationS: number | null;
  pillar: string | null;
  status: string;
  /** Info tags ("No sound yet", "Landscape"). */
  tags: Array<{ code: string; label: string }>;
  /** Open fix issues (not dismissed); the Touch-up count. */
  flagged: number;
  /** Poster via /api/media/<mediaId>/poster when true. */
  hasPoster: boolean;
  /** Calendar items using this clip (any status except rejected). */
  usedIn: number;
  /** Where the clip is in its life (media.lifecycle) and whether it is a finished video or a raw take. */
  lifecycle: Lifecycle;
  role: MediaRole;
  videoType: VideoType | null;
  /** F33: set when it is a style example (what it teaches); such a clip is never posted or used as footage. */
  exampleFor?: string | null;
  /** Set on a kept fixed copy: the original it came from. */
  derivedFrom: string | null;
  /** Library folder label (media.folder, migration 0016), or null: the screen groups by week then. */
  folder: string | null;
  /** Per-platform "posted" / "scheduled at" marks (one batched query per page). */
  marks: PlatformMarks;
  /** ISO instant the week bucket comes from: captured_at when believable (plausibleCapturedAt), else created_at. */
  at: string;
  /** ISO instant the clip was added to the library (created_at): what "Recently added" orders by. */
  addedAt: string;
  focused: boolean;
  href: string;
}

export interface LibraryPage {
  clips: LibraryClip[];
  nextCursor: string | null;
}

interface LibraryRow {
  id: string;
  source_path: string | null;
  duration_s: string | number | null;
  pillar: string | null;
  status: string;
  qa: unknown;
  poster_key: string | null;
  derived_from: string | null;
  folder?: string | null;
  captured_at: Date | null;
  created_at: Date;
  used_in: number;
  role: string | null;
  lifecycle: string | null;
  video_type: string | null;
  example_for: string | null;
  dismissed: string[] | null;
}

const libraryColumns = (folders: boolean) => `m.id, m.source_path, m.duration_s, m.pillar, m.status, m.qa, m.poster_key, m.derived_from, ${folders ? "m.folder" : "null::text as folder"}, m.captured_at, m.created_at, m.role, m.lifecycle, m.video_type, m.example_for,
  (select count(*)::int from batch_items bi where bi.media_id = m.id and bi.status <> 'rejected') as used_in,
  (select array_agg(td.code) from touchup_dismissals td where td.media_id = m.id and td.undone_at is null) as dismissed`;

// ---------- Migration 0016 guard ----------

const folderColumnCache = new WeakMap<object, { has: boolean; at: number }>();
const FOLDER_MISS_TTL_MS = 30_000;

/**
 * Does media.folder exist (migration 0016)? Checked once per process per pool when it does; when it doesn't, re-checked
 * every 30 s so applying the migration needs no restart. Every folder-aware query asks this first, so a database that is
 * behind the code shows the library without folders instead of crashing.
 */
export async function hasFolderColumn(pool: Db, now: number = Date.now()): Promise<boolean> {
  const hit = folderColumnCache.get(pool);
  if (hit && (hit.has || now - hit.at < FOLDER_MISS_TTL_MS)) return hit.has;
  const { rows } = await pool.query(`select 1 from information_schema.columns where table_schema = current_schema() and table_name = 'media' and column_name = 'folder'`);
  const has = rows.length > 0;
  folderColumnCache.set(pool, { has, at: now });
  return has;
}

/** Forget what hasFolderColumn learned (tests that add or drop the column). */
export function resetFolderColumnCache(pool: Db): void {
  folderColumnCache.delete(pool);
}

function encodeCursor(r: { created_at: Date; id: string }): string {
  return Buffer.from(`${new Date(r.created_at).toISOString()}|${r.id}`).toString("base64url");
}
function decodeCursor(c: string | null | undefined): { at: string; id: string } | null {
  if (!c) return null;
  const [at, id] = Buffer.from(c, "base64url").toString("utf8").split("|");
  return at && !Number.isNaN(Date.parse(at)) && isUuid(id) ? { at, id } : null;
}
const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

function toClip(r: LibraryRow, focused: boolean, marks: PlatformMarks = {}): LibraryClip {
  const issues = issuesOf(r.qa);
  const label = mediaLabel(r.source_path, r.id);
  const n = r.duration_s == null ? null : Number(r.duration_s);
  return {
    mediaId: r.id,
    label,
    durationS: n != null && Number.isFinite(n) ? n : null,
    pillar: r.pillar,
    status: r.status,
    tags: infoTags(issues),
    flagged: flaggedIssues(issues, r.dismissed ?? []).length,
    hasPoster: !!r.poster_key,
    usedIn: r.used_in,
    lifecycle: isLifecycle(r.lifecycle) ? r.lifecycle : "new",
    role: isMediaRole(r.role) ? r.role : "final",
    videoType: isVideoType(r.video_type) ? r.video_type : null,
    exampleFor: r.example_for ?? null,
    derivedFrom: r.derived_from,
    folder: r.folder ?? null,
    marks,
    at: new Date(plausibleCapturedAt(r.captured_at) ?? r.created_at).toISOString(),
    addedAt: new Date(r.created_at).toISOString(),
    focused,
    href: focusHref(label, r.id),
  };
}

const matchesTag = (c: LibraryClip, tag: string | undefined) => !tag || (tag === "flagged" ? c.flagged > 0 : c.tags.some((t) => t.code === tag));

// ---------- Status filters (Unsorted / Ready / Scheduled / Posted / Archived / Raw takes / All) ----------

/** Unsorted: a finished clip nobody has decided about yet (the "Sort your library" queue; same rule as lib/library/sort.ts). */
// F33: style examples (other creators' videos) never count as unsorted or ready footage.
const UNSORTED_SQL = `(m.role = 'final' and m.lifecycle = 'new' and ${NOT_EXAMPLE_SQL("m")} and m.status <> 'archived' and coalesce(m.r2_key, '') <> '')`;
const READY_SQL = `(m.role = 'final' and m.lifecycle = 'ready' and ${NOT_EXAMPLE_SQL("m")})`;
const SCHEDULED_SQL = `(m.lifecycle = 'scheduled')`;
/** The Posted folder: filed as posted, or every post went out. */
const POSTED_SQL = `(m.lifecycle = 'posted')`;
const ARCHIVED_SQL = `(m.lifecycle = 'archived')`;
/**
 * Raw takes still waiting to be edited (a take an edit was made from becomes 'used'). Not archived takes, and never a
 * style example: an example uploaded as Raw before F33 (another creator's video) is listed under Examples only.
 */
const RAW_SQL = `(m.role = 'raw' and m.lifecycle not in ('used','archived') and ${NOT_EXAMPLE_SQL("m")})`;
/** F33: other creators' videos marked "Use as style example" (never posted, never footage). */
const EXAMPLES_SQL = `(m.example_for is not null)`;
/** Badge/sidebar count of the Sort queue (the same predicates as loadSortQueue: also hides touch-up copies). */
export const UNSORTED_COUNT_SQL = `select count(*)::int as n from media m where ${UNSORTED_SQL} and not ${HIDDEN}`;
/** The clip's file name without its folders (what the creator sees on the card). */
const NAME_SQL = String.raw`regexp_replace(coalesce(m.source_path, ''), '^.*[\\/]', '')`;
const STATUS_SQL: Record<LibraryStatus, string | null> = { unsorted: UNSORTED_SQL, ready: READY_SQL, scheduled: SCHEDULED_SQL, posted: POSTED_SQL, archived: ARCHIVED_SQL, raw: RAW_SQL, examples: EXAMPLES_SQL, all: null };

function baseFilter(q: string, pillar: string | null | undefined, noType = false): { where: string[]; params: unknown[] } {
  const params: unknown[] = [];
  const where = [`not ${HIDDEN}`];
  if (q) {
    params.push(`%${likeEscape(q)}%`);
    // Also the name of any upload that led to this clip: an upload whose bytes were already in the library becomes
    // "Already in your library" / "Duplicate" and points at the older clip, which carries the older file name.
    where.push(
      `(${NAME_SQL} ilike $${params.length} or m.pillar ilike $${params.length}
        or exists (select 1 from uploads su where su.media_id = m.id and su.original_name ilike $${params.length}))`,
    );
  }
  if (pillar) {
    params.push(pillar);
    where.push(`m.pillar = $${params.length}`);
  }
  if (noType) where.push(`m.video_type is null`);
  return { where, params };
}

const ORDER: Record<LibrarySort, string> = {
  newest: "m.created_at desc, m.id desc",
  oldest: "m.created_at asc, m.id asc",
  longest: "m.duration_s desc nulls last, m.created_at desc, m.id desc",
  shortest: "m.duration_s asc nulls last, m.created_at desc, m.id desc",
};

/** Offset cursors ("o60") for the non-default sorts; newest keeps the keyset cursor. */
const offsetOf = (c: string | null | undefined): number => {
  const m = /^o(\d{1,6})$/.exec(c ?? "");
  return m ? Number(m[1]) : 0;
};

/** Counts for the status chips (same search and topic filters as the grid; the tag filter is not applied). */
export async function loadLibraryCounts(pool: Db, query: Pick<LibraryQuery, "q" | "pillar"> = {}): Promise<Record<LibraryStatus, number>> {
  const { where, params } = baseFilter((query.q ?? "").trim().slice(0, 80), query.pillar);
  const { rows } = await pool.query(
    `select count(*) filter (where ${UNSORTED_SQL})::int as unsorted, count(*) filter (where ${READY_SQL})::int as ready,
            count(*) filter (where ${SCHEDULED_SQL})::int as scheduled, count(*) filter (where ${POSTED_SQL})::int as posted,
            count(*) filter (where ${ARCHIVED_SQL})::int as archived, count(*) filter (where ${RAW_SQL})::int as raw, count(*) filter (where ${EXAMPLES_SQL})::int as examples, count(*)::int as total
       from media m where ${where.join(" and ")}`,
    params,
  );
  const r = rows[0] as { unsorted: number; ready: number; scheduled: number; posted: number; archived: number; raw: number; examples: number; total: number };
  return { unsorted: r.unsorted, ready: r.ready, scheduled: r.scheduled, posted: r.posted, archived: r.archived, raw: r.raw, examples: r.examples, all: r.total };
}

/**
 * Per-platform marks for a page of clips: ONE query. Posted wins; else the next upcoming (or, failing that, the latest)
 * unpublished non-rejected item. Rejected items never show. Untimed drafts show as scheduled with `at: null`.
 */
export async function loadPlatformMarks(pool: Db, mediaIds: readonly string[], now: Date = new Date()): Promise<Map<string, PlatformMarks>> {
  const out = new Map<string, PlatformMarks>();
  const ids = mediaIds.filter(isUuid);
  if (ids.length === 0) return out;
  const { rows } = (await pool.query(
    `select bi.media_id, bi.platform, bi.status, bi.scheduled_for from batch_items bi
      where bi.media_id = any($1::uuid[]) and bi.status <> 'rejected' and bi.platform = any($2::text[])`,
    [ids, [...MARK_PLATFORMS]],
  )) as { rows: Array<{ media_id: string; platform: (typeof MARK_PLATFORMS)[number]; status: string; scheduled_for: Date | string | null }> };
  const t = now.getTime();
  const rank = (at: number | null) => (at == null ? 2 : at >= t ? 0 : 1);
  const best = new Map<string, { at: number | null }>();
  for (const r of rows) {
    const marks = out.get(r.media_id) ?? {};
    out.set(r.media_id, marks);
    if (r.status === "published") {
      marks[r.platform] = { kind: "posted" };
      continue;
    }
    if (marks[r.platform]?.kind === "posted") continue;
    const when = r.scheduled_for == null ? null : new Date(r.scheduled_for);
    const at = when && !Number.isNaN(when.getTime()) ? when.getTime() : null;
    const k = `${r.media_id}|${r.platform}`;
    const cur = best.get(k);
    const better = !cur || rank(at) < rank(cur.at) || (rank(at) === rank(cur.at) && at != null && cur.at != null && (rank(at) === 0 ? at < cur.at : at > cur.at));
    if (better) {
      best.set(k, { at });
      marks[r.platform] = { kind: "scheduled", at: at == null ? null : new Date(at).toISOString() };
    }
  }
  return out;
}

/** Newest first by default, keyset-paged (other sorts page by offset). `q` matches the file name or pillar; the focused clip (if any) comes first on page 1. */
export async function loadLibrary(pool: Db, query: LibraryQuery = {}): Promise<LibraryPage> {
  const limit = Math.min(Math.max(query.limit ?? 60, 1), 200);
  const q = (query.q ?? "").trim().slice(0, 80);
  const sort = query.sort ?? "newest";
  const folders = await hasFolderColumn(pool);
  const cols = libraryColumns(folders);
  const offset = sort === "newest" ? 0 : offsetOf(query.cursor);
  const cursor = sort === "newest" ? decodeCursor(query.cursor) : null;
  const { where, params } = baseFilter(q, query.pillar, query.noType === true);
  const statusSql = STATUS_SQL[query.status ?? "all"];
  if (statusSql) where.push(statusSql);
  if (cursor) {
    params.push(cursor.at, cursor.id);
    where.push(`(m.created_at, m.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`);
  }
  // The tag filter runs on mapped issues (legacy rows too), so over-fetch a little when it's set.
  const fetch = query.tag ? limit * 4 : limit + 1;
  params.push(fetch);
  let sql = `select ${cols} from media m where ${where.join(" and ")} order by ${ORDER[sort]} limit $${params.length}`;
  if (offset) {
    params.push(offset);
    sql += ` offset $${params.length}`;
  }
  const { rows } = (await pool.query(sql, params)) as { rows: LibraryRow[] };

  const more = rows.length > (query.tag ? limit * 4 - 1 : limit);
  const kept = rows.map((r, i) => ({ r, i })).filter((x) => matchesTag(toClip(x.r, false), query.tag));
  const pageRows = kept.slice(0, limit);
  const last = pageRows[pageRows.length - 1];
  const hasNext = (more || kept.length > limit) && !!last;
  const nextCursor = !hasNext ? null : sort === "newest" ? encodeCursor(last.r) : `o${offset + last.i + 1}`;

  const focusRow = !cursor && !offset && isUuid(query.focus) ? ((await pool.query(`select ${cols} from media m where m.id = $1`, [query.focus])) as { rows: LibraryRow[] }).rows[0] : undefined;
  const marks = await loadPlatformMarks(pool, [...pageRows.map((x) => x.r.id), ...(focusRow ? [focusRow.id] : [])], query.now ?? new Date());
  let clips = pageRows.map((x) => toClip(x.r, false, marks.get(x.r.id)));
  if (focusRow) clips = [toClip(focusRow, true, marks.get(focusRow.id)), ...clips.filter((c) => c.mediaId !== query.focus)];
  return { clips, nextCursor };
}

// ---------- Folders ----------

export interface FolderCount {
  folder: string;
  clips: number;
}

/** The labels in use (library-visible clips only), biggest first then A to Z: feeds the "Move to folder" picker. Empty without migration 0016. */
export async function loadFolders(pool: Db): Promise<FolderCount[]> {
  if (!(await hasFolderColumn(pool))) return [];
  const { rows } = (await pool.query(
    `select m.folder, count(*)::int as n from media m where m.folder is not null and not ${HIDDEN} group by m.folder order by n desc, m.folder`,
  )) as { rows: Array<{ folder: string; n: number }> };
  return rows.map((r) => ({ folder: r.folder, clips: r.n }));
}

export type MoveResult = { ok: true; folder: string | null } | { ok: false; reason: string };

/** Sets (or clears, with null/blank) one clip's folder label. Touches nothing else; never deletes. */
export async function moveToFolder(pool: Db, mediaId: string, raw: unknown): Promise<MoveResult> {
  return moveManyToFolder(pool, [mediaId], raw);
}

/** Same as moveToFolder for several clips at once (select mode). Unknown ids are skipped; none known → "unknown clip". */
export async function moveManyToFolder(pool: Db, mediaIds: readonly string[], raw: unknown): Promise<MoveResult> {
  const ids = [...new Set(mediaIds.filter(isUuid))].slice(0, 500);
  if (ids.length === 0) return { ok: false, reason: mediaIds.length ? "unknown clip" : "no clips selected" };
  if (!(await hasFolderColumn(pool))) return { ok: false, reason: "folders need a database update" };
  const blank = raw == null || (typeof raw === "string" && raw.trim() === "");
  const check = blank ? null : checkFolderLabel(raw);
  if (check && !check.ok) return { ok: false, reason: check.reason };
  const folder = check?.ok ? check.folder : null;
  const r = await pool.query("update media set folder = $2 where id = any($1::uuid[])", [ids, folder]);
  return (r.rowCount ?? 0) > 0 ? { ok: true, folder } : { ok: false, reason: "unknown clip" };
}

// ---------- Clip dialog: where the clip is scheduled ----------

/** One calendar item using a clip (rejected ones never count, same rule as `usedIn`). */
export interface ClipUse {
  platform: string;
  scheduledFor: Date | null;
  status: string;
}

/**
 * The clip Dialog's "Where it's used" lines (only loaded for the open clip, never for the grid): up to
 * `limit` items, upcoming first (soonest first), then untimed drafts, then past ones (newest first).
 */
/**
 * A deep link (`?clip=`, an upload's "Show it") to a clip the Library hides because its touch-up fix was kept: the
 * kept copy is what the Library shows instead. Its id, else null.
 */
export async function keptFixCopyOf(pool: Db, mediaId: string): Promise<string | null> {
  if (!isUuid(mediaId)) return null;
  const { rows } = await pool.query(
    `select fixed_media_id from media_fixes where media_id = $1 and status = 'kept' and fixed_media_id is not null order by finished_at desc nulls last limit 1`,
    [mediaId],
  );
  const id = (rows as Array<{ fixed_media_id: string | null }>)[0]?.fixed_media_id;
  return id ? String(id) : null;
}

export async function loadClipUses(pool: Db, mediaId: string, now: Date, limit = 5): Promise<ClipUse[]> {
  if (!isUuid(mediaId)) return [];
  const { rows } = (await pool.query(
    `select bi.platform, bi.scheduled_for, bi.status
       from batch_items bi
      where bi.media_id = $1 and bi.status <> 'rejected'
      order by case when bi.scheduled_for >= $2 then 0 when bi.scheduled_for is null then 1 else 2 end,
               case when bi.scheduled_for >= $2 then bi.scheduled_for end asc,
               bi.scheduled_for desc,
               bi.id
      limit $3`,
    [mediaId, now, Math.min(Math.max(limit, 1), 20)],
  )) as { rows: Array<{ platform: string; scheduled_for: Date | string | null; status: string }> };
  return rows.map((r) => ({ platform: r.platform, scheduledFor: r.scheduled_for == null ? null : new Date(r.scheduled_for), status: r.status }));
}
