/**
 * F26 stream B: deterministic caption composer (no AI, no network). hook (+ body) (+ soft closer) + hashtag tail from
 * hashtags.ts, in the voice of docs/voice.md. Avoids any caption too similar (word-trigram Jaccard >= 0.6) to the
 * platform's recent captions; returns null when nothing fresh is left (the caller leaves the caption empty).
 */
import { CAPTION_BANK, contextTopicFor, type CaptionGroup } from "./caption-templates.js";
import { extractHashtags, pickHashtags } from "./hashtags.js";
import type { Platform } from "./types.js";

export const SIMILAR_WARN = 0.6;
export const SIMILAR_BLOCK = 0.8;

const h32 = (s: string): number => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
  return h;
};

/** Caption text without hashtags, lowercased words only. */
export function captionWords(text: string): string[] {
  return text
    .replace(/#[\p{L}\p{N}_]+/gu, " ")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s']/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
}

/** Word trigrams (words 1-2 long texts fall back to unigrams so short captions still compare). */
function grams(words: string[]): Set<string> {
  const out = new Set<string>();
  if (words.length < 3) {
    for (const w of words) out.add(w);
    return out;
  }
  for (let i = 0; i + 2 < words.length; i++) out.add(`${words[i]} ${words[i + 1]} ${words[i + 2]}`);
  return out;
}

/** A caption's trigrams, worked out once per text: one page compares the same few hundred captions thousands of times. */
const GRAMS_KEPT = 4000;
const gramsCache = new Map<string, ReadonlySet<string>>();
function gramsOf(text: string): ReadonlySet<string> {
  const hit = gramsCache.get(text);
  if (hit) return hit;
  const made = grams(captionWords(text));
  if (gramsCache.size >= GRAMS_KEPT) gramsCache.delete(gramsCache.keys().next().value!);
  gramsCache.set(text, made);
  return made;
}

/** Word-trigram Jaccard similarity of two captions, hashtags ignored. 0 = nothing shared, 1 = same words. */
export function captionSimilarity(a: string, b: string): number {
  const A = gramsOf(a);
  const B = gramsOf(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return inter / (A.size + B.size - inter);
}

export function maxSimilarity(caption: string, recent: Iterable<string>): number {
  let max = 0;
  for (const r of recent) max = Math.max(max, captionSimilarity(caption, r));
  return max;
}

/**
 * F33: what an auto-edit template's caption leads with (docs/voice.md voice; docs/design/F33.md "Captions"):
 *  - split breakdown: "My current four-day split…" (the number spelled out: no digits in a caption line);
 *  - day breakdown: "<Day> day, full workout…";
 *  - gym edit: no lead, a hook line from the bank as usual.
 * The day name comes from the exercise vocabulary or the creator's split (place-checked when saved).
 */
export interface CaptionTemplateContext {
  kind: "split-breakdown" | "day-breakdown" | "gym-edit";
  /** Split breakdown: the number of training days shown (3..6). */
  days?: number;
  /** Day breakdown: the day's name ("Push", "Back & Biceps"). */
  dayName?: string;
}

const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven"] as const;
const SPLIT_LEADS = ["My current {n}-day split…", "My current {n}-day split, still tweaking it…", "My current {n}-day split, nothing fancy…", "My current {n}-day split, for now…"] as const;
const DAY_LEADS = ["{d} day, full workout…", "{d} day, full workout, nothing skipped…", "{d} day, full workout, no shortcuts…", "{d} day, full workout, slow and honest…"] as const;

/** Every lead line a template may use (lint tests, the AI prefix check). Empty for a gym edit. Pure. */
export function templateCaptionLeads(t: CaptionTemplateContext | null | undefined): string[] {
  if (!t) return [];
  if (t.kind === "split-breakdown") {
    const n = Math.round(Number(t.days));
    if (!(n >= 1 && n < NUMBER_WORDS.length)) return [];
    return SPLIT_LEADS.map((l) => l.replace("{n}", NUMBER_WORDS[n]!));
  }
  if (t.kind === "day-breakdown") {
    const d = (t.dayName ?? "").replace(/\s+/g, " ").trim().replace(/\s+day$/i, "");
    if (!d || d.length > 30 || /[#@\d]/.test(d)) return [];
    // Sentence case in a caption: "Back & biceps day, full workout…".
    const name = d[0]!.toUpperCase() + d.slice(1).toLowerCase();
    return DAY_LEADS.map((l) => l.replace("{d}", name));
  }
  return [];
}

/** The fixed start a template caption must keep ("My current four-day split", "Push day, full workout"), or null. */
export function templateCaptionPrefix(t: CaptionTemplateContext | null | undefined): string | null {
  const first = templateCaptionLeads(t)[0];
  if (!first) return null;
  return first.replace(/…$/, "");
}

export interface TemplateCaptionInput {
  group: CaptionGroup;
  platform: Platform;
  /** Folder + file name of the clip ("Upper body sets"); picks body lines only when it names a topic. */
  clipContext?: string | null;
  /** Captions this platform used lately (30 days): similar ones are avoided. */
  recentCaptions?: Iterable<string>;
  /** Tag sets of the platform's last posts. */
  recentHashtagSets?: ReadonlyArray<readonly string[]>;
  seed: string;
  /** F33: an auto-edit template's pattern; its lead line replaces the hook. */
  template?: CaptionTemplateContext | null;
}

/** The text part (no tags) for one attempt. */
function compose(i: TemplateCaptionInput, attempt: number, preferFreshHook: Set<string> | null): string {
  const bank = CAPTION_BANK[i.group];
  const topic = contextTopicFor(i.clipContext);
  const base = `${i.seed}|${i.platform}|${attempt}`;
  const leads = templateCaptionLeads(i.template);
  const pool = preferFreshHook ? bank.hooks.filter((h) => !preferFreshHook.has(h)) : bank.hooks;
  const hooks = leads.length ? leads : pool.length ? pool : bank.hooks;
  const hook = hooks[h32(base + "h") % hooks.length]!;
  if (i.platform === "tiktok" || i.platform === "snapchat") return hook; // one-liner version
  const useTopic = topic && topic.group === i.group && h32(base + "t") % 5 < 3; // 60 % of captions name the topic when the clip says so
  const bodies = useTopic ? topic!.bodies : bank.bodies;
  const body = bodies[h32(base + "b") % bodies.length]!;
  const parts = [hook, body];
  // soft closer on ~1 in 3 Instagram captions, never on YouTube descriptions
  if (i.platform === "instagram" && h32(base + "c") % 3 === 0) parts.push(bank.ctas[h32(base + "k") % bank.ctas.length]!);
  return parts.join("\n");
}

/** Hooks already used in the recent captions (so a fresh hook is preferred on the first pass). */
function usedHooks(group: CaptionGroup, recent: string[]): Set<string> {
  const out = new Set<string>();
  for (const h of CAPTION_BANK[group].hooks) if (recent.some((r) => r.includes(h))) out.add(h);
  return out;
}

/**
 * Deterministic: same input gives the same caption. Hashtags are appended as the tail (`\n\n#a #b #c`), so the first
 * line works alone. null when every attempt was too similar to a recent caption.
 */
export function composeTemplateCaption(i: TemplateCaptionInput): string | null {
  const recent = [...(i.recentCaptions ?? [])];
  const used = usedHooks(i.group, recent);
  const tags = pickHashtags(i.group, i.platform, i.seed, i.recentHashtagSets ?? []);
  const tail = tags.length ? `\n\n${tags.join(" ")}` : "";
  for (const fresh of [true, false]) {
    for (let attempt = 0; attempt < 40; attempt++) {
      const text = compose(i, attempt, fresh ? used : null);
      if (maxSimilarity(text, recent) < SIMILAR_WARN) return text + tail;
    }
  }
  return null;
}

/** Tag sets (`#a #b`) of already-written captions, newest first as given. */
export function hashtagSetsOf(captions: Iterable<string>): string[][] {
  return [...captions].map((c) => extractHashtags(c));
}
