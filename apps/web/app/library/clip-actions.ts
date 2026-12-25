"use server";

import { revalidatePath } from "next/cache";
import { applyCreatorLifecycle, type LifecycleChange } from "@autopilot/db";
import { removeArchivedFiles, setAutoRemove } from "@autopilot/media/src/archive-clean.js";
import { requireSession } from "../../lib/auth/require.js";
import { getPool } from "../../lib/db.js";
import { forgetSizes } from "../../lib/library/archive-space.js";
import { isUuid } from "../../lib/library/data.js";
import { keepReady, toRawTake, toReady } from "../../lib/library/ready.js";
import { uploadStorage } from "../../lib/uploads/env.js";

/**
 * What happens to a clip, from its own screen, in Select mode and while going through Ready: archive it, move it to Raw
 * takes (something to cut from, never posted as it is) or keep it in Ready, each with a way back. Every one needs a
 * session; nothing here schedules or posts, and only removeArchivedAction deletes (after its own question).
 */

export type MoveClipsResult = { ok: true; ids: string[] } | { ok: false; error: string };
/** A whole library's worth of single sets can move in one tap. */
const MAX_IDS = 1000;
const clean = (raw: readonly unknown[] | undefined): string[] => [...new Set((raw ?? []).filter(isUuid))].slice(0, MAX_IDS);
const FAILED = "Something went wrong. Nothing was changed. Try again.";

const refresh = () => {
  revalidatePath("/library");
  revalidatePath("/library/ready");
};

/** Where a clip was before, for Undo. */
export type WasAt = { id: string; ready: boolean };
export type ArchiveResult = { ok: true; was: WasAt[]; stayed: number } | { ok: false; error: string };

/** "Archive": it shouldn't be posted or cut from. Never deleted. Returns what moved, for Undo. */
export async function archiveClipsAction(mediaIds: string[]): Promise<ArchiveResult> {
  await requireSession();
  const ids = clean(mediaIds);
  if (ids.length === 0) return { ok: false, error: "No clips selected." };
  try {
    const r = await applyCreatorLifecycle(getPool(), ids, { kind: "file", to: "archived" });
    refresh();
    const was = r.flatMap((x) => (x.ok && x.changed ? [{ id: x.mediaId, ready: x.from === "ready" }] : []));
    const refused = r.find((x): x is Extract<LifecycleChange, { ok: false }> => !x.ok);
    return was.length || !refused ? { ok: true, was, stayed: r.filter((x) => !x.ok).length } : { ok: false, error: refused.reason };
  } catch (err) {
    console.error(`library archive failed: ${(err as Error).name}`);
    return { ok: false, error: FAILED };
  }
}

/** Undo of Archive: each clip back to where it was (Ready, or not sorted). */
export async function unarchiveClipsAction(was: WasAt[]): Promise<{ ok: boolean }> {
  await requireSession();
  const list = (was ?? []).filter((w) => isUuid(w?.id)).slice(0, MAX_IDS);
  try {
    const pool = getPool();
    const back = [
      ...(await applyCreatorLifecycle(pool, list.filter((w) => w.ready).map((w) => w.id), { kind: "file", to: "ready" })),
      ...(await applyCreatorLifecycle(pool, list.filter((w) => !w.ready).map((w) => w.id), { kind: "unfile" })),
    ];
    refresh();
    return { ok: back.some((x) => x.ok) };
  } catch (err) {
    console.error(`library unarchive failed: ${(err as Error).name}`);
    return { ok: false };
  }
}

/**
 * "Remove them now" on Archived: the files of every archived video leave storage for good. Also his standing yes: from
 * here on the worker does the same a week after he archives something.
 */
export async function removeArchivedAction(): Promise<{ ok: true; removed: number; failed: number } | { ok: false; error: string }> {
  await requireSession();
  const storage = uploadStorage();
  if (!storage) return { ok: false, error: "Storage isn't set up on the server, so there's nothing to remove." };
  try {
    const r = await removeArchivedFiles(getPool(), storage);
    await setAutoRemove(getPool(), true);
    forgetSizes();
    refresh();
    return r.removed || !r.failed ? { ok: true, ...r } : { ok: false, error: "Storage didn't take that. Nothing was removed. Try again." };
  } catch (err) {
    console.error(`library remove archived failed: ${(err as Error).name}`);
    return { ok: false, error: "That stopped halfway. Try again: it goes on with what's left." };
  }
}

/** "Raw take": only something to cut from. Returns the clips that moved (one on the calendar stays). */
export async function rawTakeAction(mediaIds: string[]): Promise<MoveClipsResult> {
  await requireSession();
  const ids = clean(mediaIds);
  if (ids.length === 0) return { ok: false, error: "No clips selected." };
  try {
    const moved = await toRawTake(getPool(), ids);
    refresh();
    return moved.length ? { ok: true, ids: moved } : { ok: false, error: ids.length === 1 ? "That clip can't move: it's on the calendar, posted or a finished edit." : "None of those can move: they're on the calendar, posted or finished edits." };
  } catch (err) {
    console.error(`library raw-take failed: ${(err as Error).name}`);
    return { ok: false, error: FAILED };
  }
}

/** "It's finished": a raw take into Ready. Also Undo of the move above. */
export async function readyAgainAction(mediaIds: string[]): Promise<MoveClipsResult> {
  await requireSession();
  const ids = clean(mediaIds);
  if (ids.length === 0) return { ok: false, error: "No clips selected." };
  try {
    const moved = await toReady(getPool(), ids);
    refresh();
    return moved.length ? { ok: true, ids: moved } : { ok: false, error: "That can't be undone any more." };
  } catch (err) {
    console.error(`library ready-again failed: ${(err as Error).name}`);
    return { ok: false, error: FAILED };
  }
}

/** "Keep in Ready" while going through the clips, or take that back. */
export async function keepReadyAction(mediaIds: string[], keep: boolean): Promise<{ ok: boolean }> {
  await requireSession();
  const ids = clean(mediaIds);
  try {
    if (ids.length) await keepReady(getPool(), ids, keep !== false);
    revalidatePath("/library/ready");
    return { ok: ids.length > 0 };
  } catch (err) {
    console.error(`library keep-ready failed: ${(err as Error).name}`);
    return { ok: false };
  }
}
