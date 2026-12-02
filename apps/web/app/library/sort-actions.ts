"use server";

import { revalidatePath } from "next/cache";
import { isVideoType, VIDEO_TYPE_LABELS, type LifecycleEvent, type VideoType } from "@autopilot/core";
import { applyCreatorLifecycle, type LifecycleChange } from "@autopilot/db";
import { requireSession } from "../../lib/auth/require.js";
import { getPool } from "../../lib/db.js";
import { isUuid } from "../../lib/library/data.js";
import { restoreVideoTypes, setVideoType, setVideoTypeBulk } from "../../lib/library/sort.js";
import { writeSettingsAudit } from "../../lib/settings/audit.js";

/**
 * "Sort your library" (S1.2) server actions. Each needs a session; nothing publishes, deletes or touches a file. Filing
 * changes only media.lifecycle (through the pure rules: a clip on the calendar or one that went out is refused with a
 * reason), and the video type only media.video_type. DB errors become a fixed message (never echoed).
 */

export type SortResult = { ok: true; changed: number; refused: Array<{ mediaId: string; reason: string }> } | { ok: false; reason: string };

/** At most this many clips per tap (bulk select). */
const MAX_IDS = 200;
const FILE_TO = new Set(["posted", "ready", "archived"]);

const ids = (raw: readonly unknown[]): string[] => [...new Set(raw.filter(isUuid))].slice(0, MAX_IDS);

function summarize(r: LifecycleChange[]): SortResult {
  return { ok: true, changed: r.filter((x) => x.ok && x.changed).length, refused: r.flatMap((x) => (x.ok ? [] : [{ mediaId: x.mediaId, reason: x.reason }])) };
}

async function run(name: string, fn: () => Promise<SortResult>): Promise<SortResult> {
  let out: SortResult;
  try {
    out = await fn();
  } catch (err) {
    console.error(`library sort ${name} failed: ${(err as Error).name}`);
    out = { ok: false, reason: "Something went wrong. Try again." };
  }
  revalidatePath("/library");
  revalidatePath("/library/upload");
  return out;
}

/** "Posted already" · "Ready to post" · "Archive" on one or more clips. */
export async function fileAwayAction(mediaIds: string[], to: "posted" | "ready" | "archived"): Promise<SortResult> {
  await requireSession();
  if (!FILE_TO.has(to)) return { ok: false, reason: "Pick Posted already, Ready to post or Archive." };
  const list = ids(mediaIds ?? []);
  if (list.length === 0) return { ok: false, reason: "No clips selected." };
  const event: LifecycleEvent = { kind: "file", to };
  return run("file", async () => summarize(await applyCreatorLifecycle(getPool(), list, event)));
}

/** Undo a filing (a mis-tap): back to unsorted. Refused for clips on the calendar or that went out. */
export async function unfileAction(mediaIds: string[]): Promise<SortResult> {
  await requireSession();
  const list = ids(mediaIds ?? []);
  if (list.length === 0) return { ok: false, reason: "No clips selected." };
  return run("unfile", async () => summarize(await applyCreatorLifecycle(getPool(), list, { kind: "unfile" })));
}

/** The type chips on a card (Yap · Workout · Physique · Trading), or "" to clear. */
export async function setVideoTypeAction(mediaIds: string[], type: string): Promise<SortResult> {
  await requireSession();
  const list = ids(mediaIds ?? []);
  if (list.length === 0) return { ok: false, reason: "No clips selected." };
  if (type !== "" && !isVideoType(type)) return { ok: false, reason: "Pick Yap, Workout, Physique or Trading." };
  return run("type", async () => ({ ok: true, changed: await setVideoType(getPool(), list, type === "" ? null : type), refused: [] }));
}

export type TypeBulkResult = { ok: true; changed: number; previous: Array<{ mediaId: string; type: VideoType | null }> } | { ok: false; reason: string };

/**
 * Bulk "Set type…" (Sort and Library select bars): Workout · Physique · Yap · Trading, or "" to clear, on up to 200 clips. It goes
 * through setVideoType (media.video_type only: never lifecycle or role) and writes the acknowledged settings audit row. Returns each
 * changed clip's earlier type for Undo (restoreTypesAction). Auto edits use unsorted clips typed Workout or Physique.
 */
export async function setTypeBulkAction(mediaIds: string[], type: string): Promise<TypeBulkResult> {
  await requireSession();
  const list = ids(mediaIds ?? []);
  if (list.length === 0) return { ok: false, reason: "No clips selected." };
  if (type !== "" && !isVideoType(type)) return { ok: false, reason: "Pick Workout, Physique, Yap or Trading." };
  try {
    const pool = getPool();
    const r = await setVideoTypeBulk(pool, list, type === "" ? null : type);
    if (r.changed > 0) await writeSettingsAudit(pool, `Video type ${type === "" ? "cleared" : `set to ${VIDEO_TYPE_LABELS[type as VideoType]}`} on ${r.changed} ${r.changed === 1 ? "clip" : "clips"}`);
    revalidatePath("/library");
    revalidatePath("/library/sort");
    revalidatePath("/review");
    return { ok: true, changed: r.changed, previous: r.previous };
  } catch (err) {
    console.error(`library set-type-bulk failed: ${(err as Error).name}`);
    return { ok: false, reason: "Something went wrong. Nothing was changed." };
  }
}

/** Undo of setTypeBulkAction: each clip back to the type it had. */
export async function restoreTypesAction(previous: Array<{ mediaId: string; type: string | null }>): Promise<SortResult> {
  await requireSession();
  const clean = (previous ?? []).slice(0, MAX_IDS).flatMap((p) => (isUuid(p?.mediaId) && (p.type === null || isVideoType(p.type)) ? [{ mediaId: p.mediaId, type: p.type as VideoType | null }] : []));
  if (clean.length === 0) return { ok: false, reason: "Nothing to undo." };
  try {
    const pool = getPool();
    const n = await restoreVideoTypes(pool, clean);
    if (n > 0) await writeSettingsAudit(pool, `Video type change undone on ${n} ${n === 1 ? "clip" : "clips"}`);
    revalidatePath("/library");
    revalidatePath("/library/sort");
    revalidatePath("/review");
    return { ok: true, changed: n, refused: [] };
  } catch (err) {
    console.error(`library restore-types failed: ${(err as Error).name}`);
    return { ok: false, reason: "Something went wrong. Nothing was changed." };
  }
}
