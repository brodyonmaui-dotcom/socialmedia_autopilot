"use server";

import { applyCreatorLifecycle } from "@autopilot/db";
import {
  autoEditStatus,
  discardAutoEdit,
  feedbackContext,
  listReviewItems,
  parseFeedbackInput,
  previewAutoPick,
  queueAutoEdit,
  queueAutoPick,
  redoAutoEdit,
  redoWithFeedback,
  type AutoEditJob,
  type AutoPickPreview,
} from "@autopilot/media/src/auto-edit-store.js";
import { cancelCloudRedo, requestCloudRedo, saveDiscardReason } from "@autopilot/media/src/cloud-edits.js";
import { closeEditAlerts } from "@autopilot/media/src/edit-alerts.js";
import { chipLabel, discardLabels, isFeedbackChip } from "@autopilot/media/src/feedback.js";
import type { EditTemplate } from "@autopilot/media/src/template-settings.js";
import { blocklistFromEnv, interpretFeedback } from "@autopilot/research";
import type { Pool } from "pg";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireSession } from "../../lib/auth/require.js";
import { creatorZone } from "../../lib/calendar/load.js";
import { getPool } from "../../lib/db.js";
import type { ClipText } from "../../lib/library/add-to-calendar.js";
import { approveAndSchedule, scheduleNote } from "../../lib/library/approve-and-schedule.js";
import { isUuid } from "../../lib/library/data.js";
import { judgeCaption } from "../../lib/review/load.js";
import { DEFAULT_MAKE_TEMPLATE, isMakeTemplate, libraryTypeFor } from "../../lib/review/make.js";
import { cloudRedoNote, redoNote } from "../../lib/review/redo.js";
import { parseApproveInput } from "../../lib/review/view.js";

/**
 * /review actions (F27 A2). Every one needs a session. Nothing here publishes: "Approve & schedule" is the library's
 * normal approve path (review → ready, then drafts at the next open slots, then planApproveSome: a block warning keeps
 * that post a draft). Redo and Discard only queue a new edit / archive the video (never delete); sources are freed.
 */

export type Result<T = object> = ({ ok: true } & T) | { ok: false; error: string };
const FAILED = "Something went wrong. Nothing was changed. Try again.";

const refresh = () => {
  revalidatePath("/review");
  revalidatePath("/calendar");
  revalidatePath("/library");
  revalidatePath("/", "layout");
};
/** After a decision on a video: its "New edit ready" alert is done. Never lets a hiccup there spoil the decision. */
const decided = async (pool: Pool) => {
  await closeEditAlerts(pool).catch((err: unknown) => console.error(`review: closing the edit alert failed: ${(err as Error).name}`));
  refresh();
};

export async function approveReviewAction(fd: FormData): Promise<Result<{ note: string }>> {
  const session = await requireSession();
  const input = parseApproveInput(fd);
  if (!isUuid(input.mediaId)) return { ok: false, error: "That video wasn't found." };
  if (input.platforms.length === 0) return { ok: false, error: "Pick at least one platform." };
  let approved = false;
  try {
    const pool = getPool();
    const [item] = await listReviewItems(pool, { mediaIds: [input.mediaId], limit: 1 });
    if (!item) return { ok: false, error: "That video isn't waiting in Review any more." };
    const moved = (await applyCreatorLifecycle(pool, [input.mediaId], { kind: "approve" }))[0];
    if (!moved?.ok) return { ok: false, error: moved?.reason ?? "It couldn't be approved." };
    approved = true;
    const overrides: Record<string, ClipText> = { [input.mediaId]: { caption: input.caption, title: input.title } };
    const r = await approveAndSchedule(pool, {
      mediaIds: [input.mediaId],
      platforms: input.platforms,
      overrides,
      now: new Date(),
      timeZone: creatorZone().timeZone,
      sessionId: session.id,
      approve: true,
      tiktokInbox: item.tiktokAsDraft ? [input.mediaId] : [],
    });
    // Nothing got onto the calendar: an approved video nobody scheduled would just disappear from here.
    if (r.scheduled === 0 && r.stayed.length === 0 && (await backToReview(pool, input.mediaId))) return { ok: false, error: `${scheduleNote(r, true)}. It's still in Review.` };
    await decided(pool);
    return { ok: true, note: scheduleNote(r, true) };
  } catch (err) {
    console.error(`review approve failed: ${(err as Error).name}`);
    if (!approved) return { ok: false, error: FAILED };
    const back = await backToReview(getPool(), input.mediaId).catch(() => null);
    if (back) return { ok: false, error: "Something went wrong. Nothing was scheduled and the video is still in Review. Try again." };
    if (back === false) return { ok: false, error: "Something went wrong halfway. The posts are in the calendar, some still as drafts: approve them there." };
    return { ok: false, error: "Something went wrong. Check the calendar and Library before trying again." };
  }
}

/** Undoes Approve's review → ready when no post was made of the video. False = it has posts (or moved on). */
async function backToReview(pool: Pool, mediaId: string): Promise<boolean> {
  const { rows } = await pool.query(
    `update media set lifecycle = 'review', lifecycle_at = now(), updated_at = now()
      where id = $1 and lifecycle = 'ready' and not exists (select 1 from batch_items bi where bi.media_id = media.id and bi.status <> 'rejected') returning id`,
    [mediaId],
  );
  return rows.length === 1;
}

export async function redoReviewAction(mediaId: string): Promise<Result<{ id: string }>> {
  await requireSession();
  if (!isUuid(mediaId)) return { ok: false, error: "That video wasn't found." };
  try {
    const cloud = await requestCloudRedo(getPool(), mediaId, { feedback: "", chips: [], chipLabels: [], remember: false });
    const r = cloud ?? (await redoAutoEdit(getPool(), mediaId));
    await decided(getPool());
    return r.ok ? { ok: true, id: r.id } : { ok: false, error: r.error };
  } catch (err) {
    console.error(`review redo failed: ${(err as Error).name}`);
    return { ok: false, error: FAILED };
  }
}

/**
 * F31 Redo with feedback: the words (≤ 2,000 characters) and chips are read (Haiku when ANTHROPIC_API_KEY is set,
 * else keywords; on any AI failure only the chips), then the redo is queued with them. "Remember" (default on) also
 * saves the changes to the type, with the settings audit. The new edit lands in Review like every other.
 */
export async function redoWithFeedbackAction(mediaId: string, input: { feedback?: string; chips?: string[]; remember?: boolean }): Promise<Result<{ id: string; note: string }>> {
  await requireSession();
  if (!isUuid(mediaId)) return { ok: false, error: "That video wasn't found." };
  const fb = parseFeedbackInput({ feedback: input?.feedback, chips: input?.chips });
  if (!fb.ok) return fb;
  try {
    const pool = getPool();
    // A video Claude made: the words wait for its next session (no AI reading here, Claude reads them itself).
    const cloud = await requestCloudRedo(pool, mediaId, { feedback: fb.feedback, chips: fb.chips, chipLabels: fb.chips.filter(isFeedbackChip).map(chipLabel), remember: input?.remember !== false });
    if (cloud) {
      await decided(pool);
      return cloud.ok ? { ok: true, id: cloud.id, note: cloudRedoNote(cloud) } : { ok: false, error: cloud.error };
    }
    const ctx = await feedbackContext(pool, mediaId);
    if (!ctx.ok) return { ok: false, error: ctx.error };
    const interp =
      fb.feedback || fb.chips.length
        ? await interpretFeedback(
            { feedback: fb.feedback, chips: fb.chips, style: ctx.style, rules: ctx.rules, type: ctx.type, context: ctx.context },
            { apiKey: process.env.ANTHROPIC_API_KEY?.trim() || undefined, db: pool, blocklist: blocklistFromEnv(process.env) },
          )
        : null;
    const r = await redoWithFeedback(pool, { mediaId, feedback: fb.feedback, chips: fb.chips, interpretation: interp, remember: input?.remember !== false });
    await decided(pool);
    if (!r.ok) return { ok: false, error: r.error };
    const notes = [...(interp?.skipped ?? []), ...(interp?.reason ? [interp.reason] : [])];
    return { ok: true, id: r.id, note: redoNote({ existing: r.existing, remembered: r.remembered, summary: r.summary, notes }) };
  } catch (err) {
    console.error(`review redo-feedback failed: ${(err as Error).name}`);
    return { ok: false, error: FAILED };
  }
}

/** Discard, and why (a tapped reason, words, or nothing): the reason stays with the edit and Claude reads it before its next edits. */
export async function discardReviewAction(mediaId: string, why: { words?: string; chips?: string[] } = {}): Promise<Result<{ note: string }>> {
  await requireSession();
  if (!isUuid(mediaId)) return { ok: false, error: "That video wasn't found." };
  const fb = parseFeedbackInput({ feedback: why?.words });
  if (!fb.ok) return fb;
  const chips = discardLabels(why?.chips);
  const pool = getPool();
  try {
    const r = await discardAutoEdit(pool, mediaId);
    if (!r.ok) return { ok: false, error: r.error };
  } catch (err) {
    console.error(`review discard failed: ${(err as Error).name}`);
    return { ok: false, error: FAILED };
  }
  let note = "Discarded.";
  if (fb.feedback || chips.length) {
    note = await saveDiscardReason(pool, mediaId, { words: fb.feedback, chips }).then(
      () => "Discarded. Claude reads your reason before its next edits.",
      (err: unknown) => {
        console.error(`review discard reason failed: ${(err as Error).name}`);
        return "Discarded, but your reason couldn't be saved.";
      },
    );
  }
  await decided(pool);
  return { ok: true, note };
}

/** "Keep this version": takes a Redo back that is still waiting for Claude. The video is up for review again. */
export async function keepVersionAction(mediaId: string): Promise<Result> {
  await requireSession();
  if (!isUuid(mediaId)) return { ok: false, error: "That video wasn't found." };
  try {
    const ok = await cancelCloudRedo(getPool(), mediaId);
    refresh();
    return ok ? { ok: true } : { ok: false, error: "Too late to stop it: the new version is already on its way here." };
  } catch (err) {
    console.error(`review keep failed: ${(err as Error).name}`);
    return { ok: false, error: FAILED };
  }
}

/** Poll for queued/running edits (≤ 50 ids). */
export async function pollEditsAction(ids: string[]): Promise<AutoEditJob[]> {
  await requireSession();
  try {
    return await autoEditStatus(getPool(), ids.filter(isUuid).slice(0, 50));
  } catch {
    return [];
  }
}

/** The judge chip for an edited caption. */
export async function judgeCaptionAction(caption: string): Promise<{ label: string; tone: "ok" | "warn" }> {
  await requireSession();
  return judgeCaption(String(caption ?? "").slice(0, 2200));
}

/** "Auto-pick": what the chosen template would make right now (read-only). Unknown template = the default. */
export async function previewAutoPickAction(template?: string): Promise<Result<{ poolSize: number; edits: AutoPickPreview[]; reason: string | null; template: EditTemplate }>> {
  await requireSession();
  const t = isMakeTemplate(template) ? template : DEFAULT_MAKE_TEMPLATE;
  try {
    const r = await previewAutoPick(getPool(), { timeZone: creatorZone().timeZone, template: t });
    return { ok: true, poolSize: r.poolSize, edits: r.edits, reason: r.reason ?? null, template: t };
  } catch (err) {
    console.error(`review preview-auto-pick failed: ${(err as Error).name}`);
    return { ok: false, error: "Couldn't look through your clips. Try again." };
  }
}

/** "Make N edits": queues them with the chosen template (nothing is approved or scheduled). */
export async function queueAutoPickAction(template?: string): Promise<Result<{ ids: string[]; errors: string[] }>> {
  await requireSession();
  const t = isMakeTemplate(template) ? template : DEFAULT_MAKE_TEMPLATE;
  try {
    const r = await queueAutoPick(getPool(), { timeZone: creatorZone().timeZone, template: t });
    refresh();
    return { ok: true, ids: r.queued.map((q) => q.id), errors: r.reason && r.queued.length === 0 && r.errors.length === 0 ? [r.reason] : r.errors };
  } catch (err) {
    console.error(`review queue-auto-pick failed: ${(err as Error).name}`);
    return { ok: false, error: "Couldn't start the edits. Try again." };
  }
}

/** Library select mode → "Make an edit…" (fields: mediaId repeated, template, videoType). Redirects to /review with a note. */
export async function makeEditFromPicksForm(fd: FormData): Promise<void> {
  await requireSession();
  const ids = [...new Set(fd.getAll("mediaId").map(String).filter(isUuid))];
  const rawTemplate = String(fd.get("template") ?? "montage");
  const template: EditTemplate = isMakeTemplate(rawTemplate) ? rawTemplate : "montage";
  const videoType = libraryTypeFor(template, String(fd.get("videoType") ?? ""));
  let q: string;
  try {
    const r = await queueAutoEdit(getPool(), { videoType, sourceIds: ids, template, origin: "manual" });
    q = r.ok ? `note=${encodeURIComponent(r.existing ? "That edit is already being made." : "Making your edit. It shows up here in a few minutes.")}` : `error=${encodeURIComponent(r.error)}`;
  } catch (err) {
    console.error(`review make-edit failed: ${(err as Error).name}`);
    q = `error=${encodeURIComponent(FAILED)}`;
  }
  refresh();
  redirect(`/review?${q}`);
}
