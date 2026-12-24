"use server";

import { revalidatePath } from "next/cache";
import { askMoment, skipMoment } from "@autopilot/media/src/cloud-moments.js";
import { getClipNotes } from "@autopilot/media/src/cloud-clips.js";
import { addAsk, askFirst, removeAsk } from "@autopilot/media/src/cloud-queue.js";
import { closeEditAlerts } from "@autopilot/media/src/edit-alerts.js";
import { requireSession } from "../../lib/auth/require.js";
import { creatorZone } from "../../lib/calendar/load.js";
import { getPool } from "../../lib/db.js";
import { isUuid } from "../../lib/library/data.js";
import { toRawTake } from "../../lib/library/ready.js";
import { askedNote, type ClaudeList } from "../../lib/review/asks.js";
import { loadClaudeList } from "../../lib/review/claude-list.js";
import { editorNow } from "../../lib/review/start-editor.js";

/**
 * Claude's list, from the creator's side: ask for an edit, put one first, take one off, decide on a suggested moment.
 * Every one needs a session. Nothing here edits, approves or posts: an editing session works the list off and its
 * videos wait in Review like all the others.
 */

export type AskActionResult = { ok: true; id: string; note: string } | { ok: false; error: string };
const FAILED = "Something went wrong. Nothing was sent. Try again.";
const refresh = () => {
  revalidatePath("/review");
  revalidatePath("/library");
};
const failed = (what: string, err: unknown) => console.error(`${what} failed: ${(err as Error).name}`);

const listNow = () => loadClaudeList(getPool(), new Date(), creatorZone().timeZone).catch(() => null);

/** "Make an edit": style, words and (from the Library) the clips. A Ready clip he sends to be edited is footage from then on: it moves to Raw takes. */
export async function askForEditAction(input: { style?: string; words?: string; clipIds?: string[] }): Promise<AskActionResult> {
  await requireSession();
  const clipIds = [...new Set((input?.clipIds ?? []).filter(isUuid))];
  try {
    const pool = getPool();
    const r = await addAsk(pool, { style: input?.style, words: input?.words, clipIds });
    if (!r.ok) return r;
    let moved = 0;
    if (clipIds.length && !r.existing) {
      // A finished video of his stays Ready: it can go out as it is too.
      const notes = await getClipNotes(pool).catch(() => ({}) as Awaited<ReturnType<typeof getClipNotes>>);
      moved = (await toRawTake(pool, clipIds.filter((id) => notes[id]?.kind !== "finished"), { onlyReady: true }).catch(() => [])).length;
    }
    await editorNow();
    refresh();
    return { ok: true, id: r.id, note: askedNote(await listNow(), r.id, { existing: r.existing, moved }) };
  } catch (err) {
    failed("ask for an edit", err);
    return { ok: false, error: FAILED };
  }
}

/** "Do this first". */
export async function askFirstAction(id: string): Promise<{ ok: boolean }> {
  await requireSession();
  try {
    const ok = isUuid(id) && (await askFirst(getPool(), id));
    refresh();
    return { ok };
  } catch (err) {
    failed("ask first", err);
    return { ok: false };
  }
}

/** "Take off the list", and "OK" under one that couldn't be made. */
export async function removeAskAction(id: string): Promise<{ ok: boolean }> {
  await requireSession();
  try {
    const ok = isUuid(id) && (await removeAsk(getPool(), id));
    if (ok) await closeEditAlerts(getPool()).catch((err: unknown) => failed("closing its alert", err));
    refresh();
    return { ok };
  } catch (err) {
    failed("remove from the list", err);
    return { ok: false };
  }
}

/** "Start now": Claude works its list off right away, and makes its own picks when there's room in Review. */
export async function startNowAction(): Promise<{ ok: boolean; error?: string }> {
  await requireSession();
  const say = await editorNow();
  refresh();
  if (say === "off") return { ok: false, error: "That didn't work. Claude starts by itself at its next time." };
  if (say === "enough") return { ok: false, error: "Claude was started often enough today. It goes on by itself at its next time." };
  return { ok: true };
}

/** The list as it is now (the Review page asks every few seconds). Null = couldn't load; keep what's shown. */
export async function claudeListAction(): Promise<ClaudeList | null> {
  await requireSession();
  return listNow();
}

/** "Make this" on a suggested moment. */
export async function askMomentAction(id: string): Promise<AskActionResult> {
  await requireSession();
  try {
    const r = await askMoment(getPool(), String(id));
    if (!r.ok) return r;
    await editorNow();
    refresh();
    return { ok: true, id: r.id, note: askedNote(await listNow(), r.id, { existing: r.existing }) };
  } catch (err) {
    failed("ask for a moment", err);
    return { ok: false, error: FAILED };
  }
}

/** "Skip" on a suggested moment. */
export async function skipMomentAction(id: string): Promise<{ ok: boolean }> {
  await requireSession();
  try {
    const ok = await skipMoment(getPool(), String(id));
    refresh();
    return { ok };
  } catch (err) {
    failed("skip a moment", err);
    return { ok: false };
  }
}
