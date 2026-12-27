// Route cores for the browser upload (F23, server only). The route files are thin wrappers (requireSession +
// pool + R2 from env) so these stay testable with a fake storage. JSON in, JSON out, never cached; errors are
// fixed plain words (no keys, upload ids or upstream bodies).
import type { MultipartStorage } from "@autopilot/media/src/storage.js";
import { askForUpload } from "@autopilot/media/src/upload-asks.js";
import type { DirectStorage } from "./direct.js";
import { abortUpload, checkUploads, completeUpload, putPart, signParts, startUpload, STORAGE_FAILED, uploadedParts, uploadStatuses, type Queryable, type Refusal } from "./data.js";
import { addDiary } from "@autopilot/media/src/upload-diary.js";
import { isUuid, MAX_BATCH_FILES, PART_SIZE, parsePartNumber } from "./validate.js";

export interface UploadDeps {
  db: Queryable;
  storage: MultipartStorage | null;
  /** S1.3 presigner + ListParts (null: R2 env missing, or a test without it). */
  direct?: DirectStorage | null;
  log?: (line: string) => void;
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, no-store" } });

const refused = (r: Refusal) => json(r.status, { error: r.error });

/** A JSON object sent as the body; null = it isn't one. */
async function sent(req: Request): Promise<Record<string, unknown> | null> {
  const v: unknown = await req.json().catch(() => null);
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
const BAD_BODY = "That request couldn't be read.";
const TRY_AGAIN = "Something went wrong. Try again.";

/** POST { files: [{ name, size }] } → 200 [{ name, size, already, mediaId? }]: which picked files are in already. */
export async function handleCheck(d: Pick<UploadDeps, "db">, req: Request): Promise<Response> {
  const files = (await sent(req))?.files;
  if (!Array.isArray(files) || files.length > MAX_BATCH_FILES) return json(400, { error: BAD_BODY });
  return json(200, await checkUploads(d.db, files as Array<{ name: string; size: number }>));
}

/**
 * POST { name, size, type, relPath?, role, videoType, topic?, exampleFor?, ask?, mode } → 200 { uploadId, partSize, direct,
 * resumed? }: opens one upload, or goes on with the same file's upload that broke off. 400 = this file can't be uploaded
 * (say why); 503 = not now, the browser tries again by itself. `ask` = what Claude should make of it.
 */
export async function handleStart(d: UploadDeps, req: Request): Promise<Response> {
  const f = await sent(req);
  if (!f) return json(400, { error: BAD_BODY });
  const log = d.log ?? console.error;
  try {
    const r = await startUpload(d.db, d.storage, { ...f, resume: true }, log, d.direct ?? null);
    if (!r.ok) return json(r.error === STORAGE_FAILED ? 503 : 400, { error: r.error });
    const ask = f.ask as { style?: unknown; words?: unknown } | undefined;
    if (ask) await askForUpload(d.db, r.uploadId, ask);
    const { ok: _ok, ...up } = r;
    return json(200, up);
  } catch (err) {
    log(`upload start failed: ${(err as Error)?.name}`);
    return json(503, { error: TRY_AGAIN });
  }
}

/** POST { uploadId, style, words } → 200 { listed }: what Claude should make of a video that's on its way, or just in. */
export async function handleAsk(d: Pick<UploadDeps, "db"> & { startEditor?: () => Promise<unknown> }, req: Request): Promise<Response> {
  const b = await sent(req);
  if (!b || !isUuid(b.uploadId)) return json(400, { error: BAD_BODY });
  const r = await askForUpload(d.db, b.uploadId, b);
  if (!r.ok) return json(400, { error: r.error });
  if (r.listed) await d.startEditor?.();
  return json(200, { listed: r.listed });
}

/** POST { lines } → 200: the phone's upload diary (diary.ts). */
export async function handleDiary(d: Pick<UploadDeps, "db">, req: Request): Promise<Response> {
  return (await addDiary(d.db, (await sent(req))?.lines)) ? json(200, { ok: true }) : json(400, { error: BAD_BODY });
}

/** PUT body = raw bytes of part n → 200 { etag }. Oversized bodies are refused before (by Content-Length) or right after reading. */
export async function handlePart(d: UploadDeps, id: string, nRaw: string, req: Request): Promise<Response> {
  if (!isUuid(id)) return json(400, { error: "Bad upload id." });
  const n = parsePartNumber(nRaw);
  if (n === null) return json(400, { error: "Bad part number." });
  const declared = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > PART_SIZE) return json(413, { error: "The part is bigger than the part size." });
  const body = new Uint8Array(await req.arrayBuffer());
  if (body.byteLength > PART_SIZE) return json(413, { error: "The part is bigger than the part size." });
  const r = await putPart(d.db, d.storage, id, n, body, d.log);
  return r.ok ? json(200, { etag: r.etag }) : refused(r);
}

/** POST → 200 { status } ("uploaded", or the later status when already completed). */
export async function handleComplete(d: UploadDeps, id: string): Promise<Response> {
  const r = await completeUpload(d.db, d.storage, id, d.log, d.direct ?? null);
  return r.ok ? json(200, { status: r.status }) : refused(r);
}

/** POST { parts: [1, 2, …] } → 200 { urls: [{ n, url }], ttlS }: presigned PUT URLs for those parts (S1.3). */
export async function handleSign(d: UploadDeps, id: string, req: Request): Promise<Response> {
  const parts = (await sent(req))?.parts;
  if (!Array.isArray(parts)) return json(400, { error: "Send { parts: [numbers] }." });
  const r = await signParts(d.db, d.direct ?? null, id, parts, d.log);
  return r.ok ? json(200, { urls: r.urls, ttlS: r.ttlS }) : refused(r);
}

/** GET → 200 { partSize, parts: [{ n, size }] }: what R2 already holds, for resuming after the screen locked (S1.3). */
export async function handleParts(d: UploadDeps, id: string): Promise<Response> {
  const r = await uploadedParts(d.db, d.direct ?? null, id, d.log);
  return r.ok ? json(200, { partSize: r.partSize, parts: r.parts }) : refused(r);
}

/** POST → 200 { status: "aborted" }. */
export async function handleAbort(d: UploadDeps, id: string): Promise<Response> {
  const r = await abortUpload(d.db, d.storage, id, d.log);
  return r.ok ? json(200, { status: r.status }) : refused(r);
}

/** GET ?ids=a,b → 200 [{ id, status, mediaId?, posterUrl?, error? }] for exactly those ids. */
export async function handleStatus(d: Pick<UploadDeps, "db">, url: string): Promise<Response> {
  const raw = new URL(url, "http://local").searchParams.get("ids") ?? "";
  const ids = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (ids.length > MAX_BATCH_FILES || ids.some((id) => !isUuid(id))) return json(400, { error: "Bad upload ids." });
  return json(200, await uploadStatuses(d.db, ids));
}
