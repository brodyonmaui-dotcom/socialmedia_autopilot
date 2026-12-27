/** Server-only loader for /review: the cards (caption suggestion, next open slots, judge chip) and the edits being made. */
import { captionGroupForClip, composeTemplateCaption, hashtagSetsOf, type Platform } from "@autopilot/core";
import { listAutoEditJobs, listReviewItems, type AutoEditJob, type ReviewItem } from "@autopilot/media/src/auto-edit-store.js";
import { openMoments } from "@autopilot/media/src/cloud-moments.js";
import { getCloudQueue } from "@autopilot/media/src/cloud-queue.js";
import { hashtagProblem } from "@autopilot/media/src/cloud-rules.js";
import { lintText } from "@autopilot/research";
import type { Pool } from "pg";
import { createSlotPicker } from "../calendar/next-slot.js";
import { whenText } from "../library/add-to-calendar.js";
import { getIgTrialReels, type IgTrialView } from "../settings/ig-trial.js";
import { clipName, type ClaudeList } from "./asks.js";
import { loadClaudeList } from "./claude-list.js";
import { judgeChip, REVIEW_PLATFORMS, type ReviewPlatform } from "./view.js";

const CAPTION_REPEAT_DAYS = 14;

export interface ReviewCard {
  item: ReviewItem;
  /** Template caption to start from; "" for trading / unknown types (the creator writes it). */
  suggestion: string;
  /** YouTube title to start from (the hook, ≤ 100 chars) or "". */
  title: string;
  /** Next open slot per platform ("Mon, 6:30 PM"), the same on every card: the one it gets if he approves it next. null = none in the next 30 days. */
  slots: Record<ReviewPlatform, string | null>;
  judge: { label: string; tone: "ok" | "warn" };
  /** "Version A" when another version of the same video waits here too. */
  version: string | null;
  /** His request this edit answers ("" = no words); null = nobody asked for it. */
  asked: string | null;
}

/** Part of a long talk Claude suggests as its own short. */
export interface MomentCard {
  id: string;
  mediaId: string;
  title: string;
  why: string;
  said: string;
  inS: number;
  outS: number;
  /** "1:01 to 1:32". */
  span: string;
  clip: string;
  clipUrl: string;
  hasPoster: boolean;
}
const at = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

export interface ReviewData {
  /** What Claude is making and going to make, in order. */
  list: ClaudeList;
  moments: MomentCard[];
  /** Waiting for the creator. */
  cards: ReviewCard[];
  /** Instagram trial reels: on in Settings, and allowed? */
  trial: IgTrialView;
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
  const tags = caption.trim() ? hashtagProblem(caption) : null; // every post gets its hashtags
  return judgeChip(caption, tags ? [...res.issues, { severity: "warn" as const, message: `${tags[0]!.toUpperCase()}${tags.slice(1)}` }] : res.issues);
}

export async function loadReview(pool: Pool, now: Date, timeZone: string): Promise<ReviewData> {
  const [items, jobs, moments, queue, recent, trial] = await Promise.all([
    listReviewItems(pool, { limit: 200, order: "footage" }),
    listAutoEditJobs(pool, { failedSinceHours: 24 }),
    openMoments(pool),
    getCloudQueue(pool),
    pool.query(`select distinct caption from batch_items where platform = 'instagram' and caption <> '' and created_at >= $1::timestamptz`, [new Date(now.getTime() - CAPTION_REPEAT_DAYS * 86_400_000).toISOString()]),
    getIgTrialReels(pool),
  ]);
  const used = new Set<string>((recent.rows as Array<{ caption: string }>).map((r) => r.caption));
  const todo = items.filter((i) => !i.redo);
  const askedFor = new Map(queue.asks.flatMap((a) => a.editIds.map((e) => [e, a.words] as const)));
  // Picked once per platform: a pick takes its slot, so picking per card would push the later cards back.
  const picker = todo.length ? await createSlotPicker(pool, now, timeZone) : null;
  const slots = {} as Record<ReviewPlatform, string | null>;
  for (const p of REVIEW_PLATFORMS) {
    const at = picker?.pick(p.id as Platform) ?? null;
    slots[p.id] = at ? whenText(at, timeZone) : null;
  }
  const cards: ReviewCard[] = todo.map((item) => {
    const g = captionGroupForClip(item.videoType); // trading / unknown → no suggestion
    const suggestion = item.cloud
      ? item.cloud.caption // Claude wrote one for this very video
      : g === null
        ? ""
        : (composeTemplateCaption({ group: g, platform: "instagram", clipContext: item.hook ?? "", template: item.captionTemplate, recentCaptions: used, recentHashtagSets: hashtagSetsOf([...used].slice(-5).reverse()), seed: `review:${item.mediaId}` }) ?? "");
    if (suggestion) used.add(suggestion);
    return { item, suggestion, title: item.cloud ? item.cloud.title : (item.hook ?? "").slice(0, 100), slots, judge: judgeCaption(suggestion), version: versionLabel(item, items), asked: (item.autoEditId && askedFor.get(item.autoEditId)) ?? null };
  });
  return {
    list: await loadClaudeList(pool, now, timeZone, items),
    moments: moments.map((m) => ({ id: m.id, mediaId: m.mediaId, title: m.title, why: m.why, said: m.said, inS: m.inS, outS: m.outS, span: `${at(m.inS)} to ${at(m.outS)}`, clip: clipName(m.clipName), clipUrl: `/app/media/clip/${encodeURIComponent(m.mediaId)}`, hasPoster: m.hasPoster })),
    cards,
    trial,
    jobs,
  };
}
