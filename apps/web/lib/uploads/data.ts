// Browser upload data layer (F23, server only). One `uploads` row per file: start (S3 multipart created under the
// private incoming/<id>.<ext> key) → parts (S1.3 "direct": 16 MiB parts the phone PUTs straight to R2 with presigned
// URLs; "proxy" fallback: 8 MiB parts sent through this server) → complete (checked against what R2 really holds,
// then 'uploaded' + a pg_notify so the worker's media-ingest starts at once) or abort. Storage and DB are injected so the rules are testable with a fake
// storage. Never logs or returns keys, upload ids or upstream bodies; errors are fixed plain words.
import { randomUUID } from "node:crypto";
import type { MultipartStorage } from "@autopilot/media/src/storage.js";
import { PRESIGN_TTL_S, type DirectStorage } from "./direct.js";
import {
  baseName,
  checkPartSize,
  checkUploadFile,
  DIRECT_PART_SIZE,
  folderFromRelPath,
  incomingKey,
  isUuid,
  MAX_BATCH_FILES,
  PART_SIZE,
  partCount,
  parseUploadChoices,
} from "./validate.js";

/** The channel the worker's media-ingest LISTENs on; the payload is the upload id. */
export const INGEST_CHANNEL = "media_ingest";
/** Most part URLs signed in one request. */
export const MAX_SIGN_PARTS = 32;

export interface Queryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

export type UploadStatus = "uploading" | "uploaded" | "processing" | "done" | "duplicate" | "failed" | "aborted";

/** Stored per part in uploads.parts (jsonb). */
export interface StoredPart {
  n: number;
  etag: string;
  size: number;
}

export type Refusal = { ok: false; status: 400 | 404 | 409 | 410 | 413 | 502 | 503; error: string };

export const STORAGE_OFF = "Storage (R2) isn't set up on the server, so uploads are off.";
export const STORAGE_FAILED = "Storage didn't accept that. Try again.";
const NOT_FOUND: Refusal = { ok: false, status: 404, error: "No such upload." };
/** Refuse a new upload while this many are still open (a runaway client, not the 200-file batch). */
export const MAX_OPEN_UPLOADS = 400;

const refuse = (status: Refusal["status"], error: string): Refusal => ({ ok: false, status, error });
const label = (err: unknown) => (err as Error)?.name ?? "error";
/** Storage doesn't know this multipart upload (any more). */
const isGone = (err: unknown) => (err as Error)?.name === "NoSuchUpload" || (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode === 404;

/** "Already in?" before uploading: same basename + size in a done/duplicate upload. Input order kept. */
export async function checkUploads(db: Queryable, files: Array<{ name: string; size: number }>): Promise<Array<{ name: string; size: number; already: boolean; mediaId?: string }>> {
  if (!Array.isArray(files)) throw new Error("files must be a list");
  if (files.length > MAX_BATCH_FILES) throw new Error(`at most ${MAX_BATCH_FILES} files per batch`);
  const asked = files.map((f) => ({ base: typeof f?.name === "string" ? baseName(f.name) : "", size: typeof f?.size === "number" && Number.isSafeInteger(f.size) && f.size >= 0 ? f.size : -1 }));
  const valid = asked.filter((f) => f.base && f.size >= 0);
  const found = new Map<string, string | null>();
  if (valid.length) {
    const { rows } = await db.query(
      `select distinct on (u.original_name, u.size_bytes) u.original_name, u.size_bytes::text as size, u.media_id
         from uploads u
         join unnest($1::text[], $2::bigint[]) as q(name, size) on q.name = u.original_name and q.size = u.size_bytes
         left join media m on m.id = u.media_id
        where u.status in ('done','duplicate')
          and (m.id is null or m.lifecycle <> 'archived' or m.r2_key is not null)
        order by u.original_name, u.size_bytes, u.finished_at desc nulls last`,
      [valid.map((f) => f.base), valid.map((f) => f.size)],
    );
    for (const r of rows as Array<{ original_name: string; size: string; media_id: string | null }>) found.set(`${r.original_name}\u0000${r.size}`, r.media_id);
  }
  return files.map((f, i) => {
    const key = `${asked[i]!.base}\u0000${asked[i]!.size}`;
    const out = { name: f?.name, size: f?.size };
    if (!found.has(key)) return { ...out, already: false };
    const mediaId = found.get(key);
    return mediaId ? { ...out, already: true, mediaId } : { ...out, already: true };
  });
}

export type StartResult = { ok: true; uploadId: string; partSize: number; direct: boolean; /** It goes on where an earlier try stopped. */ resumed?: true } | { ok: false; error: string };

export interface StartInput {
  name?: unknown;
  size?: unknown;
  type?: unknown;
  relPath?: unknown;
  /** 0019: "raw" (auto-edit it) or "final" (post as is); the video type; an optional topic. */
  role?: unknown;
  videoType?: unknown;
  topic?: unknown;
  /** F33: what a style example (another creator's video) teaches; absent = the creator's own video. */
  exampleFor?: unknown;
  /** "direct" (default when the server can presign) or "proxy" (the browser's fallback when R2 refused it, e.g. no CORS rule). */
  mode?: unknown;
  /** The creator's own picker: the same file, broken off earlier, goes on from what R2 already holds. */
  resume?: boolean;
}

/** Direct uploads that broke off (the page was closed or reloaded) and can still go on; the worker closes them after 24 h. */
const BROKEN_OFF = `u.status = 'uploading' and u.s3_upload_id is not null and u.part_size = ${DIRECT_PART_SIZE} and u.updated_at > now() - interval '23 hours'
  and not exists (select 1 from auto_edits a where a.upload_id = u.id)`;

/**
 * Their names, for the hint on the upload page: picking the file again is all it takes. A running upload only shows a sign
 * of life each time it asks for the next 8 parts (128 MB), so on a weak signal ten quiet minutes can still be a running one.
 * Left out: a video that made it in on a later try.
 */
export async function brokenOffUploads(db: Queryable): Promise<string[]> {
  const { rows } = await db.query(
    `select u.original_name from uploads u where ${BROKEN_OFF} and u.updated_at < now() - interval '10 minutes'
        and not exists (select 1 from uploads l where l.original_name = u.original_name and l.created_at > u.created_at and l.status in ('uploaded','processing','done','duplicate'))
      group by u.original_name order by max(u.updated_at) desc limit 20`,
  );
  return (rows as Array<{ original_name: string }>).map((r) => r.original_name);
}

/**
 * Validates the file, creates the R2 multipart upload and the row ('uploading'). Only the basename is stored, plus the
 * creator's choices (role, type, topic). `direct` tells the browser to PUT 16 MiB parts to presigned URLs.
 */
export async function startUpload(db: Queryable, storage: MultipartStorage | null, f: StartInput, log: (l: string) => void = console.error, direct: DirectStorage | null = null): Promise<StartResult> {
  const check = checkUploadFile({ name: f?.name, size: f?.size, type: f?.type });
  if (!check.ok) return { ok: false, error: check.error };
  if (!storage) return { ok: false, error: STORAGE_OFF };
  const open = Number((await db.query("select count(*)::int as n from uploads where status = 'uploading'")).rows[0]?.n ?? 0);
  if (open >= MAX_OPEN_UPLOADS) return { ok: false, error: "Too many uploads are still open. Let them finish or cancel some first." };
  const folder = folderFromRelPath(typeof f.relPath === "string" ? f.relPath : null);
  const choices = parseUploadChoices(f);
  const useDirect = !!direct && f.mode !== "proxy";
  const partSize = useDirect ? DIRECT_PART_SIZE : PART_SIZE;
  if (useDirect && f.resume === true) {
    // Same name and same size to the byte. What he chose this time counts.
    const { rows } = await db.query(
      `update uploads set updated_at = now(), role = $3, video_type = $4, topic = $5, folder = coalesce($6, folder)
        where status = 'uploading' and id = (select u.id from uploads u where ${BROKEN_OFF} and u.original_name = $1 and u.size_bytes = $2 and u.example_for is not distinct from $7 order by u.updated_at desc limit 1)
        returning id`,
      [check.name, f.size, choices.role, choices.videoType, choices.topic, folder, choices.exampleFor],
    );
    if (rows[0]) return { ok: true, uploadId: String(rows[0].id), partSize, direct: true, resumed: true };
  }
  const id = randomUUID();
  const key = incomingKey(id, check.ext);
  let s3UploadId: string;
  try {
    s3UploadId = await storage.createMultipart(key, check.contentType ?? "application/octet-stream");
  } catch (err) {
    log(`upload start: storage refused (${label(err)})`);
    return { ok: false, error: STORAGE_FAILED };
  }
  try {
    // F33: an example's choice is stored with the upload (migration 0023), so ingest marks it in the same insert.
    if (choices.exampleFor)
      await db.query(
        `insert into uploads (id, original_name, size_bytes, content_type, folder, r2_key, s3_upload_id, role, video_type, topic, part_size, example_for)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [id, check.name, f.size, check.contentType, folder, key, s3UploadId, choices.role, choices.videoType, choices.topic, partSize, choices.exampleFor],
      );
    else
      await db.query(
        `insert into uploads (id, original_name, size_bytes, content_type, folder, r2_key, s3_upload_id, role, video_type, topic, part_size)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [id, check.name, f.size, check.contentType, folder, key, s3UploadId, choices.role, choices.videoType, choices.topic, partSize],
      );
  } catch (err) {
    await storage.abortMultipart(key, s3UploadId).catch(() => {});
    throw err;
  }
  return { ok: true, uploadId: id, partSize, direct: useDirect };
}

interface Row {
  id: string;
  status: UploadStatus;
  size_bytes: string | number;
  r2_key: string;
  s3_upload_id: string | null;
  parts: StoredPart[];
  part_size: string | number | null;
}

const load = async (db: Queryable, id: string): Promise<Row | null> =>
  ((await db.query("select id, status, size_bytes, r2_key, s3_upload_id, parts, part_size from uploads where id = $1", [id])).rows[0] as Row | undefined) ?? null;

/** The row's part size (0019); older rows and fakes without the column used the 8 MiB proxy size. */
const partSizeOf = (r: Pick<Row, "part_size">): number => {
  const n = Number(r.part_size ?? PART_SIZE);
  return Number.isInteger(n) && n > 0 ? n : PART_SIZE;
};

/** One part: the row must be 'uploading'; the size must fit the file (validate.ts); a re-sent part replaces the old one. */
export async function putPart(db: Queryable, storage: MultipartStorage | null, id: string, n: number, body: Uint8Array, log: (l: string) => void = console.error): Promise<{ ok: true; etag: string } | Refusal> {
  if (!isUuid(id)) return refuse(400, "Bad upload id.");
  if (!Number.isInteger(n) || n < 1 || n > 10_000) return refuse(400, "Bad part number.");
  if (body.byteLength > PART_SIZE) return refuse(413, "The part is bigger than the part size.");
  if (!storage) return refuse(503, STORAGE_OFF);
  const row = await load(db, id);
  if (!row) return NOT_FOUND;
  if (row.status !== "uploading" || !row.s3_upload_id) return refuse(409, `This upload is ${row.status}, so it takes no more parts.`);
  if (partSizeOf(row) > PART_SIZE) return refuse(409, "This upload sends its parts straight to storage, not through the server.");
  const size = check(checkPartSize(n, body.byteLength, Number(row.size_bytes), partSizeOf(row)));
  if (size) return size;
  let etag: string;
  try {
    etag = await storage.uploadPart(row.r2_key, row.s3_upload_id, n, body);
  } catch (err) {
    log(`upload part: storage refused (${label(err)})`);
    return refuse(502, STORAGE_FAILED);
  }
  const part: StoredPart = { n, etag, size: body.byteLength };
  const upd = await db.query(
    `update uploads
        set parts = coalesce((select jsonb_agg(e) from jsonb_array_elements(parts) e where (e->>'n')::int <> $2), '[]'::jsonb) || jsonb_build_array($3::jsonb),
            updated_at = now()
      where id = $1 and status = 'uploading'
      returning id`,
    [id, n, JSON.stringify(part)],
  );
  if (!upd.rows[0]) return refuse(409, "This upload was closed while the part was sent.");
  return { ok: true, etag };
}

function check(c: ReturnType<typeof checkPartSize>): Refusal | null {
  return c.ok ? null : refuse(c.status, c.error);
}

/** Parts 1..count all present, sizes adding up to the file: the list to complete with, else what's missing. */
export function completeParts(parts: StoredPart[], fileSize: number, partSize: number = PART_SIZE): { ok: true; parts: Array<{ partNumber: number; etag: string }> } | { ok: false; error: string } {
  const count = partCount(fileSize, partSize);
  const byN = new Map(parts.map((p) => [p.n, p]));
  const missing: number[] = [];
  for (let n = 1; n <= count; n++) if (!byN.has(n)) missing.push(n);
  if (missing.length) return { ok: false, error: `Parts missing: ${missing.slice(0, 10).join(", ")}${missing.length > 10 ? "…" : ""}.` };
  if ([...byN.keys()].some((n) => n > count)) return { ok: false, error: "There are parts past the end of the file." };
  const total = [...byN.values()].reduce((s, p) => s + p.size, 0);
  if (total !== fileSize) return { ok: false, error: "The parts don't add up to the file size." };
  return { ok: true, parts: [...byN.values()].sort((a, b) => a.n - b.n).map((p) => ({ partNumber: p.n, etag: p.etag })) };
}

const LATER: UploadStatus[] = ["uploaded", "processing", "done", "duplicate"];

/** All parts in → R2 completes the object → 'uploaded'. Idempotent: an already-completed upload returns its status. */
export async function completeUpload(db: Queryable, storage: MultipartStorage | null, id: string, log: (l: string) => void = console.error, direct: DirectStorage | null = null): Promise<{ ok: true; status: UploadStatus } | Refusal> {
  if (!isUuid(id)) return refuse(400, "Bad upload id.");
  const row = await load(db, id);
  if (!row) return NOT_FOUND;
  if (LATER.includes(row.status)) return { ok: true, status: row.status };
  if (row.status !== "uploading" || !row.s3_upload_id) return refuse(409, `This upload is ${row.status}.`);
  if (!storage) return refuse(503, STORAGE_OFF);
  // What R2 really holds is the truth (direct parts never touch this server); without the presigner, the parts the
  // proxy route recorded.
  let have: StoredPart[] = row.parts ?? [];
  if (direct) {
    try {
      have = await direct.listParts(row.r2_key, row.s3_upload_id);
    } catch (err) {
      log(`upload complete: storage list refused (${label(err)})`);
      return refuse(502, STORAGE_FAILED);
    }
  }
  const parts = completeParts(have, Number(row.size_bytes), partSizeOf(row));
  if (!parts.ok) return refuse(400, parts.error);
  try {
    await storage.completeMultipart(row.r2_key, row.s3_upload_id, parts.parts);
  } catch (err) {
    const now = await load(db, id);
    if (now && LATER.includes(now.status)) return { ok: true, status: now.status }; // a concurrent complete won
    log(`upload complete: storage refused (${label(err)})`);
    return refuse(502, STORAGE_FAILED);
  }
  const upd = await db.query(`update uploads set status = 'uploaded', updated_at = now() where id = $1 and status = 'uploading' returning status`, [id]);
  if (upd.rows[0]) {
    // Wake the worker now instead of at its next minute tick (the tick stays as the fallback).
    await db.query(`select pg_notify($1, $2)`, [INGEST_CHANNEL, id]).catch((err: unknown) => log(`upload complete: notify skipped (${label(err)})`));
    return { ok: true, status: "uploaded" };
  }
  const now = await load(db, id);
  return now && LATER.includes(now.status) ? { ok: true, status: now.status } : refuse(409, `This upload is ${now?.status ?? "gone"}.`);
}

/** Upload row for signing / listing: open, direct, with an S3 upload. */
async function openDirect(db: Queryable, direct: DirectStorage | null, id: string): Promise<{ ok: true; row: Row & { s3_upload_id: string } } | Refusal> {
  if (!isUuid(id)) return refuse(400, "Bad upload id.");
  if (!direct) return refuse(503, STORAGE_OFF);
  const row = await load(db, id);
  if (!row) return NOT_FOUND;
  if (row.status !== "uploading" || !row.s3_upload_id) return refuse(409, `This upload is ${row.status}, so it takes no more parts.`);
  return { ok: true, row: row as Row & { s3_upload_id: string } };
}

/**
 * Presigned PUT URLs for these part numbers of one open upload (S1.3). Each is valid PRESIGN_TTL_S and only for that
 * object, that multipart upload and that part number; the browser asks again for the next batch as it goes. Asking is
 * the only sign of life of a direct upload, so it counts as activity (the worker closes uploads untouched for 24 h).
 */
export async function signParts(
  db: Queryable,
  direct: DirectStorage | null,
  id: string,
  partNumbers: readonly unknown[],
  log: (l: string) => void = console.error,
): Promise<{ ok: true; urls: Array<{ n: number; url: string }>; ttlS: number } | Refusal> {
  const open = await openDirect(db, direct, id);
  if (!open.ok) return open;
  const count = partCount(Number(open.row.size_bytes), partSizeOf(open.row));
  const ns = [...new Set(partNumbers)];
  if (ns.length === 0 || ns.length > MAX_SIGN_PARTS) return refuse(400, `Ask for 1 to ${MAX_SIGN_PARTS} parts at a time.`);
  if (!ns.every((n): n is number => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= count)) return refuse(400, "Bad part number.");
  const alive = await db.query(`update uploads set updated_at = now() where id = $1 and status = 'uploading' returning id`, [id]);
  if (!alive.rows[0]) return refuse(409, "This upload was closed, so it takes no more parts.");
  try {
    const urls = await Promise.all(ns.map(async (n) => ({ n, url: await direct!.presignPart(open.row.r2_key, open.row.s3_upload_id, n, PRESIGN_TTL_S) })));
    return { ok: true, urls: urls.sort((a, b) => a.n - b.n), ttlS: PRESIGN_TTL_S };
  } catch (err) {
    log(`upload sign: storage refused (${label(err)})`);
    return refuse(502, STORAGE_FAILED);
  }
}

/** Resume (S1.3): the parts R2 already holds for this open upload, so the browser sends only the missing ones. */
export async function uploadedParts(
  db: Queryable,
  direct: DirectStorage | null,
  id: string,
  log: (l: string) => void = console.error,
): Promise<{ ok: true; partSize: number; parts: Array<{ n: number; size: number }> } | Refusal> {
  const open = await openDirect(db, direct, id);
  if (!open.ok) return open;
  try {
    const listed = await direct!.listParts(open.row.r2_key, open.row.s3_upload_id);
    return { ok: true, partSize: partSizeOf(open.row), parts: listed.map((p) => ({ n: p.n, size: p.size })) };
  } catch (err) {
    if (isGone(err)) {
      // Storage doesn't know it any more, so it can never be finished: closed, and the next try starts a new one.
      await db.query(`update uploads set status = 'aborted', updated_at = now(), finished_at = now() where id = $1 and status = 'uploading'`, [id]);
      return refuse(410, "This upload can't go on. Start it again.");
    }
    log(`upload parts: storage refused (${label(err)})`);
    return refuse(502, STORAGE_FAILED);
  }
}

/**
 * Cancel before processing ('uploading' or 'uploaded') → 'aborted'; the parts / raw object are dropped now when
 * storage allows (s3_upload_id cleared), else by the worker's cleanup. Idempotent on an aborted row.
 */
export async function abortUpload(db: Queryable, storage: MultipartStorage | null, id: string, log: (l: string) => void = console.error): Promise<{ ok: true; status: "aborted" } | Refusal> {
  if (!isUuid(id)) return refuse(400, "Bad upload id.");
  const upd = await db.query(
    `update uploads u set status = 'aborted', updated_at = now(), finished_at = now()
       from (select id, status as was from uploads where id = $1 for update) o
      where u.id = o.id and u.status in ('uploading','uploaded')
      returning o.was, u.r2_key, u.s3_upload_id`,
    [id],
  );
  const hit = upd.rows[0] as { was: UploadStatus; r2_key: string; s3_upload_id: string | null } | undefined;
  if (!hit) {
    const row = await load(db, id);
    if (!row) return NOT_FOUND;
    if (row.status === "aborted") return { ok: true, status: "aborted" };
    return refuse(409, `This upload is ${row.status}, so it can't be cancelled.`);
  }
  if (storage && hit.s3_upload_id) {
    try {
      if (hit.was === "uploading") await storage.abortMultipart(hit.r2_key, hit.s3_upload_id);
      else await storage.deleteObject(hit.r2_key);
      await db.query("update uploads set s3_upload_id = null where id = $1 and status = 'aborted'", [id]);
    } catch (err) {
      log(`upload abort: storage cleanup deferred to the worker (${label(err)})`); // the row stays aborted either way
    }
  }
  return { ok: true, status: "aborted" };
}

export interface UploadStatusView {
  id: string;
  status: UploadStatus;
  mediaId?: string;
  posterUrl?: string;
  error?: string;
}

/** Status of exactly the rows these ids name (never anything else), in the order asked. */
export async function uploadStatuses(db: Queryable, ids: string[]): Promise<UploadStatusView[]> {
  const want = [...new Set(ids)].filter(isUuid);
  if (!want.length) return [];
  const { rows } = await db.query(
    `select u.id, u.status, u.media_id, u.error, m.poster_key
       from uploads u left join media m on m.id = u.media_id
      where u.id = any($1::uuid[])`,
    [want],
  );
  const byId = new Map((rows as Array<{ id: string; status: UploadStatus; media_id: string | null; error: string | null; poster_key: string | null }>).map((r) => [r.id, r]));
  return want.flatMap((id) => {
    const r = byId.get(id);
    if (!r) return [];
    const v: UploadStatusView = { id: r.id, status: r.status };
    if (r.media_id) v.mediaId = r.media_id;
    if (r.media_id && r.poster_key) v.posterUrl = `/app/media/poster/${encodeURIComponent(r.media_id)}`;
    if (r.error) v.error = r.error;
    return [v];
  });
}
