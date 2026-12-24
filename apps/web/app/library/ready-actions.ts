"use server";

import { revalidatePath } from "next/cache";
import { requireSession } from "../../lib/auth/require.js";
import { creatorZone } from "../../lib/calendar/load.js";
import { getPool } from "../../lib/db.js";
import { parsePlatforms, type ClipText } from "../../lib/library/add-to-calendar.js";
import { approveAndSchedule, scheduleNote } from "../../lib/library/approve-and-schedule.js";
import { isUuid } from "../../lib/library/data.js";

/**
 * "Ready to post" form. Fields: mediaId (repeated), platform (repeated), caption:<mediaId>, title:<mediaId>, intent = "approve" | "draft".
 * "approve" = drafts at the next open slots, then the normal approve path (block warnings stay drafts). "draft" = drafts only.
 * The confirm dialog's times come from previewAddToCalendarAction (library/actions.ts). It answers with a note or the reason and
 * never redirects: that would start the upload page over, and with it any upload still running and the captions he typed.
 */
export async function approveAndScheduleAction(fd: FormData): Promise<{ ok: true; note: string } | { ok: false; error: string }> {
  const session = await requireSession();
  const ids = [...new Set(fd.getAll("mediaId").map(String).filter(isUuid))];
  const platforms = parsePlatforms(fd.getAll("platform").map(String));
  const approve = String(fd.get("intent") ?? "approve") !== "draft";
  if (ids.length === 0) return { ok: false, error: "Pick at least one clip." };
  if (platforms.length === 0) return { ok: false, error: "Pick at least one platform." };
  const overrides: Record<string, ClipText> = {};
  for (const id of ids) {
    const caption = fd.get(`caption:${id}`);
    const title = fd.get(`title:${id}`);
    overrides[id] = { ...(typeof caption === "string" ? { caption: caption.slice(0, 2200) } : {}), ...(typeof title === "string" ? { title: title.slice(0, 100) } : {}) };
  }
  let note: string | null = null;
  try {
    note = scheduleNote(await approveAndSchedule(getPool(), { mediaIds: ids, platforms, overrides, now: new Date(), timeZone: creatorZone().timeZone, sessionId: session.id, approve }), approve);
  } catch (err) {
    console.error(`ready approve-and-schedule failed: ${(err as Error).name}`);
  }
  revalidatePath("/library/upload");
  revalidatePath("/calendar");
  revalidatePath("/", "layout");
  return note === null ? { ok: false, error: "Something went wrong. Check the calendar before trying again." } : { ok: true, note };
}
