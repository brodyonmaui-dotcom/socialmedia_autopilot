"use server";

import { revalidatePath } from "next/cache";
import { creatorZone } from "../../lib/calendar/load.js";
import { requireSession } from "../../lib/auth/require.js";
import { getPool } from "../../lib/db.js";
import { addToCalendar, parsePlatforms, planAddToCalendar, type AddPlan, type AddResult } from "../../lib/library/add-to-calendar.js";
import { moveManyToFolder } from "../../lib/library/data.js";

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
