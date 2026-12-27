/**
 * What the creator wants made of a video that's still on its way up. Kept next to its upload, and put on Claude's list
 * (cloud-queue.ts) as soon as the clip exists. One settings row, no migration. Nothing here edits, approves or posts.
 */
import { addAsk, ASK_LIMITS, type AskResult } from "./cloud-queue.js";
import { isCloudTemplate } from "./cloud-rules.js";
import type { AutoEditDb } from "./sessions.js";
import { changeSettingRow, readSettingRow } from "./settings-row.js";

export const UPLOAD_ASKS_KEY = "upload_asks";
/** An upload that never came doesn't keep its words for longer. */
const KEEP_MS = 3 * 24 * 3600_000;

interface Waiting {
  uploadId: string;
  style: string | null;
  words: string;
  at: string;
}
const waiting = (v: unknown, now: Date): Waiting[] => (Array.isArray(v) ? (v as Waiting[]).filter((w) => typeof w?.uploadId === "string" && now.getTime() - Date.parse(w.at) < KEEP_MS) : []);

/** Says it, changes it, or (both empty) takes it back. A video that's in already goes on Claude's list at once. */
export async function askForUpload(
  db: AutoEditDb,
  uploadId: string,
  input: { style?: unknown; words?: unknown },
  now: Date = new Date(),
): Promise<{ ok: true; /** On Claude's list now, not only noted. */ listed: boolean } | { ok: false; error: string }> {
  const look = async () =>
    (await db.query(`select u.status, u.media_id, u.example_for, exists (select 1 from auto_edits a where a.upload_id = u.id) as made from uploads u where u.id = $1`, [uploadId])).rows[0] as
      | { status: string; media_id: string | null; example_for: string | null; made: boolean }
      | undefined;
  const u = await look();
  if (!u || u.made) return { ok: false, error: "That upload wasn't found." };
  if (u.example_for) return { ok: false, error: "That's a style example, not your own footage." };
  if (u.status === "failed" || u.status === "aborted") return { ok: false, error: "That upload didn't work. Upload the video again." };
  const style = isCloudTemplate(input.style) ? input.style : null;
  const words = [...String(input.words ?? "").trim()].slice(0, ASK_LIMITS.words).join("");
  await changeSettingRow(db, UPLOAD_ASKS_KEY, (v) => {
    const others = waiting(v, now).filter((w) => w.uploadId !== uploadId);
    return { value: style || words ? [...others, { uploadId, style, words, at: now.toISOString() }] : others, out: null };
  });
  // In already, or it came in while this was written down.
  const mediaId = (await look())?.media_id;
  const r = mediaId ? await listUploadAsk(db, uploadId, mediaId, now) : null;
  return r && !r.ok ? r : { ok: true, listed: r !== null };
}

/** The clip is there: its words go on Claude's list, under the upload's own id, so twice is once. null = he said nothing about it. */
export async function listUploadAsk(db: AutoEditDb, uploadId: string, mediaId: string, now: Date = new Date()): Promise<AskResult | null> {
  const w = waiting(await readSettingRow(db, UPLOAD_ASKS_KEY), now).find((x) => x.uploadId === uploadId);
  if (!w) return null;
  const r = await addAsk(db, { style: w.style, words: w.words, clipIds: [mediaId] }, { now, id: uploadId });
  await changeSettingRow(db, UPLOAD_ASKS_KEY, (v) => ({ value: waiting(v, now).filter((x) => x.uploadId !== uploadId), out: null }));
  return r;
}
