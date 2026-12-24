/** Server-only: loads Claude's list (requests, what was sent back, and how far each one is). */
import { listReviewItems, type ReviewItem } from "@autopilot/media/src/auto-edit-store.js";
import { getCloudQueue, openAsks } from "@autopilot/media/src/cloud-queue.js";
import { canStartEditor } from "@autopilot/media/src/editor-start.js";
import { chipLabel } from "@autopilot/media/src/feedback.js";
import type { Pool } from "pg";
import { relativeTime } from "../engagement/queries.js";
import { buildClaudeList, type ClaudeList, type RedoInput } from "./asks.js";
import { fmtLength, typeName } from "./view.js";

/** A video the creator sent back, as the list needs it (null = it wasn't sent back). */
export function redoInput(item: ReviewItem, now: Date): RedoInput | null {
  const r = item.redo;
  if (!r) return null;
  const first = item.cloud?.caption.split("\n")[0]?.trim();
  return {
    id: r.id,
    mediaId: item.mediaId,
    title: item.cloud?.title.trim() || first || `${typeName(item.videoType)} edit ${fmtLength(item.durationS)}`.trim(),
    style: item.template,
    said: r.words,
    chips: r.chips.map(chipLabel),
    clipUrl: item.clipUrl,
    posterUrl: item.posterUrl,
    byClaude: r.byClaude,
    failed: r.failed,
    cant: r.cant,
    at: r.at,
    sent: relativeTime(r.at, now),
  };
}

/** `items` = Review's videos when they're loaded already. */
export async function loadClaudeList(pool: Pool, now: Date, timeZone: string, items?: readonly ReviewItem[]): Promise<ClaudeList> {
  const [all, asks, queue] = await Promise.all([items ?? listReviewItems(pool, { limit: 200 }), openAsks(pool), getCloudQueue(pool)]);
  return buildClaudeList({ asks, redos: all.flatMap((i) => redoInput(i, now) ?? []), queue, now, timeZone, agoText: (at) => relativeTime(at, now), startable: canStartEditor(process.env) });
}
