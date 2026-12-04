"use server";

import { isExampleFor, markAsExample, unmarkExample, EXAMPLE_MARK_MAX } from "@autopilot/media/src/auto-edit-store.js";
import { revalidatePath } from "next/cache";
import { creatorZone } from "../../lib/calendar/load.js";
import { requireSession } from "../../lib/auth/require.js";
import { getPool } from "../../lib/db.js";
import { addToCalendar, parsePlatforms, planAddToCalendar, type AddPlan, type AddResult } from "../../lib/library/add-to-calendar.js";
import { isUuid, moveManyToFolder } from "../../lib/library/data.js";

/**
 * Library server actions. Every one needs a session; DB errors become a fixed message (never echoed).
 * None of them publishes, deletes or touches a file: they change a folder label or add DRAFT calendar items.
 */

export type ActionResult<T> = ({ ok: true } & T) | { ok: false; reason: string };

async function guarded<T extends object>(name: string, fn: () => Promise<ActionResult<T>>): Promise<ActionResult<T>> {
  let out: ActionResult<T>;
  try {
    out = await fn();
  } catch (err) {
    console.error(`library ${name} failed: ${(err as Error).name}`);
    out = { ok: false, reason: "something went wrong" };
  }
  revalidatePath("/library");
  return out;
}

const strings = (v: FormDataEntryValue[]): string[] => v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim());

/**
 * "Move to folder…" (form fields `mediaId`, `folder` = a new name, `existing` = a label already in use; a typed
 * name wins, both blank clears the folder). Same label rules as the ingest `--folder` flag. Only the label changes.
 */
export async function moveToFolderAction(formData: FormData): Promise<ActionResult<{ folder: string | null }>> {
  await requireSession();
  const typed = String(formData.get("folder") ?? "").trim();
  const chosen = typed || String(formData.get("existing") ?? "");
  // One or many `mediaId` fields (select mode sends every ticked clip).
  const ids = strings(formData.getAll("mediaId"));
  return guarded("move-folder", async () => moveManyToFolder(getPool(), ids, chosen));
}

/** "Add to calendar…" preview: the time each ticked clip would get per platform. Read-only. */
export async function previewAddToCalendarAction(mediaIds: string[], platforms: string[]): Promise<ActionResult<{ plan: AddPlan }>> {
  await requireSession();
  try {
    const plan = await planAddToCalendar(getPool(), { mediaIds, platforms: parsePlatforms(platforms), now: new Date(), timeZone: creatorZone().timeZone });
    return { ok: true, plan };
  } catch (err) {
    console.error(`library preview-add failed: ${(err as Error).name}`);
    return { ok: false, reason: "something went wrong" };
  }
}

/** "Add to calendar" confirm (repeated `mediaId` and `platform` fields): DRAFT items only, nothing approved. */
export async function addToCalendarAction(formData: FormData): Promise<ActionResult<AddResult>> {
  const session = await requireSession();
  const ids = strings(formData.getAll("mediaId"));
  const platforms = parsePlatforms(strings(formData.getAll("platform")));
  if (ids.length === 0) return { ok: false, reason: "no clips selected" };
  if (platforms.length === 0) return { ok: false, reason: "no platform chosen" };
  return guarded("add-to-calendar", async () => ({ ok: true, ...(await addToCalendar(getPool(), { mediaIds: ids, platforms, now: new Date(), timeZone: creatorZone().timeZone, sessionId: session.id })) }));
}

/**
 * F33 "Use as style example…": the ticked videos are other creators' videos that teach a template (or a type's style).
 * They are archived, never posted and never used as footage. Settings audit is written by the store.
 */
export async function markExampleAction(mediaIds: string[], exampleFor: string): Promise<ActionResult<{ marked: number }>> {
  await requireSession();
  const ids = [...new Set((mediaIds ?? []).map(String).filter(isUuid))];
  if (ids.length === 0) return { ok: false, reason: "Pick at least one video." };
  if (ids.length > EXAMPLE_MARK_MAX) return { ok: false, reason: `Pick at most ${EXAMPLE_MARK_MAX} videos.` };
  if (!isExampleFor(exampleFor)) return { ok: false, reason: "Choose what the example teaches." };
  let out: ActionResult<{ marked: number }>;
  try {
    const r = await markAsExample(getPool(), ids, exampleFor);
    out = r.ok ? { ok: true, marked: r.marked } : { ok: false, reason: r.error };
  } catch (err) {
    console.error(`library mark-example failed: ${(err as Error).name}`);
    out = { ok: false, reason: "Something went wrong. Nothing was changed." };
  }
  revalidatePath("/library");
  revalidatePath("/styles");
  return out;
}

/** "Not an example": clears the mark (the video stays archived; restore it from the Library as usual). */
export async function unmarkExampleAction(mediaIds: string[]): Promise<ActionResult<{ unmarked: number }>> {
  await requireSession();
  const ids = [...new Set((mediaIds ?? []).map(String).filter(isUuid))].slice(0, EXAMPLE_MARK_MAX);
  if (ids.length === 0) return { ok: false, reason: "Pick at least one video." };
  let out: ActionResult<{ unmarked: number }>;
  try {
    const r = await unmarkExample(getPool(), ids);
    out = r.ok ? { ok: true, unmarked: r.unmarked } : { ok: false, reason: r.error };
  } catch (err) {
    console.error(`library unmark-example failed: ${(err as Error).name}`);
    out = { ok: false, reason: "Something went wrong. Nothing was changed." };
  }
  revalidatePath("/library");
  revalidatePath("/styles");
  return out;
}
