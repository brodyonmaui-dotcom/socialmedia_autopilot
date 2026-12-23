"use server";

import { isExampleFor, markAsExample } from "@autopilot/media/src/auto-edit-store.js";
import { requireSession } from "../../lib/auth/require.js";
import { getPool } from "../../lib/db.js";
import { isUuid } from "../../lib/library/data.js";
import { checkUploads, startUpload } from "../../lib/uploads/data.js";
import { uploadDirect, uploadStorage } from "../../lib/uploads/env.js";

/**
 * Browser upload server actions (F23). Both need a session. Nothing here publishes or deletes: "check" only
 * reads, "start" opens one private R2 multipart upload + an 'uploading' row (basename + folder name only).
 */

/** Which picked files are already in (same basename + size, processed). */
export async function checkUploadsAction(files: { name: string; size: number }[]): Promise<{ name: string; size: number; already: boolean; mediaId?: string }[]> {
  await requireSession();
  // Before migration 0017 there's no uploads table: treat every file as new; start then explains.
  return checkUploads(getPool(), files).catch(() => files.map((f) => ({ name: f.name, size: f.size, already: false })));
}

/**
 * Opens one upload. `direct`: the client asks /app/media/upload/<uploadId>/sign for presigned URLs and PUTs parts of
 * `partSize` bytes straight to R2 (S1.3); otherwise (or with mode "proxy", its fallback when R2 refuses the browser)
 * it PUTs them to /app/media/upload/<uploadId>/part/<n>. `resumed`: the same file broke off earlier and goes on from there. role / videoType / topic are the creator's choices (0019).
 */
export async function startUploadAction(f: {
  name: string;
  size: number;
  type: string;
  relPath?: string;
  role?: "raw" | "final";
  videoType?: "yap" | "workout" | "physique" | "trading" | null;
  topic?: string;
  /** F33: "Style example (never posted)": what it teaches. The library row is created already marked and archived. */
  exampleFor?: string | null;
  mode?: "direct" | "proxy";
}): Promise<{ ok: true; uploadId: string; partSize: number; direct: boolean; resumed?: true } | { ok: false; error: string }> {
  await requireSession();
  try {
    return await startUpload(getPool(), uploadStorage(), { ...f, resume: true }, console.error, uploadDirect());
  } catch (err) {
    console.error(`upload start failed: ${(err as Error).name}`);
    if ((err as { code?: string }).code === "42P01") return { ok: false, error: "Uploads aren't set up on the server yet: apply migration 0017 (docs/runbooks/uploads.md)." };
    if ((err as { code?: string }).code === "42703") return { ok: false, error: "Uploads need migration 0019 on the server (docs/runbooks/lifecycle.md)." };
    return { ok: false, error: "Something went wrong. Try again." };
  }
}

/**
 * F33 fallback only. The "Style example (never posted)" choice now travels with the upload (startUploadAction
 * `exampleFor`, uploads.example_for) and ingest creates the library row already marked and archived, so this is a
 * harmless no-op for those. It still marks a video that isn't an example yet (an upload started before that change).
 */
export async function markUploadedExampleAction(mediaId: string, exampleFor: string): Promise<{ ok: true } | { ok: false; error: string }> {
  await requireSession();
  if (!isUuid(mediaId)) return { ok: false, error: "That video wasn't found." };
  if (!isExampleFor(exampleFor)) return { ok: false, error: "Choose what the example teaches." };
  try {
    const cur = (await getPool().query(`select example_for from media where id = $1`, [mediaId])).rows[0] as { example_for: string | null } | undefined;
    if (cur?.example_for) return { ok: true }; // already marked at ingest
    const r = await markAsExample(getPool(), [mediaId], exampleFor);
    return r.ok ? { ok: true } : { ok: false, error: r.error };
  } catch (err) {
    console.error(`upload mark-example failed: ${(err as Error).name}`);
    return { ok: false, error: "Couldn't mark it as an example. Do it from the Library." };
  }
}
