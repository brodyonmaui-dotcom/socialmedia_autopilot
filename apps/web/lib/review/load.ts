/** Server-only loader for /review: the cards (caption suggestion, next open slots, judge chip) and the edits being made. */
import { captionGroupForClip, composeTemplateCaption, hashtagSetsOf, type Platform } from "@autopilot/core";
import { chipLabel, listAutoEditJobs, listReviewItems, type AutoEditJob, type ReviewItem } from "@autopilot/media/src/auto-edit-store.js";
import { lintText } from "@autopilot/research";
import type { Pool } from "pg";
import { createSlotPicker } from "../calendar/next-slot.js";
import { relativeTime } from "../engagement/queries.js";
import { whenText } from "../library/add-to-calendar.js";
import { fmtLength, judgeChip, REVIEW_PLATFORMS, typeName, type ReviewPlatform } from "./view.js";

const CAPTION_REPEAT_DAYS = 14;

export interface ReviewCard {
  item: ReviewItem;
  /** Template caption to start from; "" for trading / unknown types (the creator writes it). */
  suggestion: string;
  /** YouTube title to start from (the hook, ≤ 100 chars) or "". */
  title: string;
  /** Next open slot per platform ("Mon, 6:30 PM"); null = none in the next 7 days. */
  slots: Record<ReviewPlatform, string | null>;
  judge: { label: string; tone: "ok" | "warn" };
  /** "Version A" when another version of the same video waits here too. */
  version: string | null;
}

/** A video the creator sent back with Redo: one line until the new version is here. */
export interface WaitingEdit {
  mediaId: string;
  /** Its title, or "Workout edit 0:24". */
  name: string;
  clipUrl: string;
  posterUrl: string | null;
  redoId: string;
  byClaude: boolean;
  failed: boolean;
  words: string | null;
  chips: string[];
  /** "20 min ago". */
  sent: string;
}

export function waitingEdit(item: ReviewItem, now: Date): WaitingEdit | null {
  const r = item.redo;
  if (!r) return null;
  const first = item.cloud?.caption.split("\n")[0]?.trim();
  return {
    mediaId: item.mediaId,
    name: item.cloud?.title.trim() || first || `${typeName(item.videoType)} edit ${fmtLength(item.durationS)}`.trim(),
    clipUrl: item.clipUrl,
    posterUrl: item.posterUrl,
    redoId: r.id,
    byClaude: r.byClaude,
    failed: r.failed,
    words: r.words,
    chips: r.chips.map(chipLabel),
    sent: relativeTime(r.at, now),
  };
}

export interface ReviewData {
  /** Sent back, waiting for the new version (newest first). */
  waiting: WaitingEdit[];
  /** Waiting for the creator. */
  cards: ReviewCard[];
  /** Edits being made plus the last day's failures. */
  jobs: AutoEditJob[];
}

/** "Version B", only while there is another version here to compare it with. */
export const versionLabel = (item: Pick<ReviewItem, "mediaId" | "version">, all: ReadonlyArray<Pick<ReviewItem, "mediaId" | "version">>): string | null =>
  item.version && all.some((o) => o.mediaId !== item.mediaId && o.version?.family === item.version!.family) ? `Version ${item.version.label}` : null;

const blocklist = (env: NodeJS.ProcessEnv = process.env): string[] => (env.PRIVACY_BLOCKLIST ?? "").split(",").map((s) => s.trim()).filter(Boolean);

/** Lints one caption for the judge chip (same privacy rules as the calendar's warnings). */
export function judgeCaption(caption: string, env: NodeJS.ProcessEnv = process.env) {
  const res = caption.trim() ? lintText({ text: caption, kind: "caption", platform: "instagram", blocklist: blocklist(env) }) : { ok: true, issues: [] };
  return judgeChip(caption, res.issues);
}

export async function loadReview(pool: Pool, now: Date, timeZone: string): Promise<ReviewData> {
  const [items, jobs, recent] = await Promise.all([
    listReviewItems(pool, { limit: 50, order: "footage" }),
    listAutoEditJobs(pool, { failedSinceHours: 24 }),
    pool.query(`select distinct caption from batch_items where platform = 'instagram' and caption <> '' and created_at >= $1::timestamptz`, [new Date(now.getTime() - CAPTION_REPEAT_DAYS * 86_400_000).toISOString()]),
  ]);
  const used = new Set<string>((recent.rows as Array<{ caption: string }>).map((r) => r.caption));
  const todo = items.filter((i) => !i.redo);
  const waiting = items.filter((i) => i.redo).sort((a, b) => b.redo!.at.localeCompare(a.redo!.at)).map((i) => waitingEdit(i, now)!);
  const picker = todo.length ? await createSlotPicker(pool, now, timeZone) : null;
  const cards: ReviewCard[] = todo.map((item) => {
    const g = captionGroupForClip(item.videoType); // trading / unknown → no suggestion
    const suggestion = item.cloud
      ? item.cloud.caption // Claude wrote one for this very video
      : g === null
        ? ""
        : (composeTemplateCaption({ group: g, platform: "instagram", clipContext: item.hook ?? "", template: item.captionTemplate, recentCaptions: used, recentHashtagSets: hashtagSetsOf([...used].slice(-5).reverse()), seed: `review:${item.mediaId}` }) ?? "");
    if (suggestion) used.add(suggestion);
    const slots = {} as Record<ReviewPlatform, string | null>;
    for (const p of REVIEW_PLATFORMS) {
      const at = picker?.pick(p.id as Platform) ?? null;
      slots[p.id] = at ? whenText(at, timeZone) : null;
    }
    return { item, suggestion, title: item.cloud ? item.cloud.title : (item.hook ?? "").slice(0, 100), slots, judge: judgeCaption(suggestion), version: versionLabel(item, items) };
  });
  return { waiting, cards, jobs };
}
