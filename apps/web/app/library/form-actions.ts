"use server";

import { redirect } from "next/navigation";
import { requireSession } from "../../lib/auth/require.js";
import { noteParams, safeBack, withNote } from "../../lib/library/screen.js";
import { addedNote } from "../../lib/library/add-to-calendar.js";
import { batchRedirect } from "../../lib/calendar/model.js";
import { addToCalendarAction, moveToFolderAction } from "./actions.js";

/**
 * Form wrappers for the Library page: each calls the matching server action in ./actions.ts
 * (which checks the session and does the work) and then redirects to `back` with the result in the URL, so
 * the page can show a note without client state and a refresh never re-sends the form. No logic of their own.
 */

const backOf = (fd: FormData) => safeBack(fd.get("back"));

export async function moveFolderForm(formData: FormData): Promise<void> {
  await requireSession();
  const r = await moveToFolderAction(formData);
  redirect(withNote(backOf(formData), r.ok ? noteParams({ kind: "moved" }) : noteParams({ kind: "error", reason: r.reason })));
}

/** "Add to calendar…" confirm: drafts land in the calendar week of the first one; a note says what happened. */
export async function addToCalendarForm(formData: FormData): Promise<void> {
  await requireSession();
  const r = await addToCalendarAction(formData);
  if (!r.ok) redirect(withNote(backOf(formData), noteParams({ kind: "error", reason: r.reason })));
  if (r.added === 0 || !r.firstWeek) redirect(withNote(backOf(formData), noteParams({ kind: "error", reason: "nothing was added" })));
  redirect(`${batchRedirect(r.firstWeek)}&note=${encodeURIComponent(addedNote(r.added, r.skipped.length))}`);
}
