// F31 rep detection, the vision labels (only with ANTHROPIC_API_KEY): six 360 px frames of a clip (already stripped
// of metadata, packages/media vision-frames.ts) → per frame { activity: rep|rest|walking|setup|posing|other,
// exercise? }. F33: the exercise is one id from the fixed vocabulary (@autopilot/core EXERCISES) or nothing, and
// "posing" marks the frames a hook or an outro can use.
// Haiku 5.5, JSON only, zod-validated, counted in the shared monthly cap (ai_caption_spend_<YYYY-MM>) even when the
// reply can't be used. Location boundary: the prompt forbids describing the place, and every exercise is mapped onto
// the vocabulary and linted (no place, nothing blocklisted) or dropped. Never throws, never logs the key.
import Anthropic from "@anthropic-ai/sdk";
import { EXERCISES, exerciseById, matchExercise } from "@autopilot/core";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
// Deep import (import-free file): research never pulls the ffmpeg side of @autopilot/media into its importers.
import { VISION_ACTIVITIES, VISION_EXERCISE_MAX, type VisionFrame } from "@autopilot/media/src/vision.js";
import { addSpendCents, AI_CAPTION_BUDGET_CENTS, CAPTION_MODEL, readSpendCents, usageCents, type CaptionDb } from "./caption-ai.js";
import { placeSafe } from "./feedback-ai.js";

export const VISION_AI_MODEL = CAPTION_MODEL; // claude-haiku-5-5

export interface VisionAiDeps {
  apiKey?: string;
  db?: CaptionDb;
  now?: Date;
  log?: (line: string) => void;
  client?: Pick<Anthropic, "messages">;
  budgetCents?: number;
  blocklist?: string[];
}

export type VisionLabelResult =
  | { ok: true; frames: VisionFrame[]; costCents: number; model: string }
  | { ok: false; reason: "no-key" | "budget" | "invalid" | "failed"; costCents: number };

const ReplySchema = z.object({
  frames: z.array(z.object({ frame: z.number(), activity: z.enum(VISION_ACTIVITIES), exercise: z.string() })),
});

/** The vocabulary as the prompt lists it: "id (Name)", one per line. */
export const VISION_EXERCISE_LIST = EXERCISES.map((e) => `${e.id} (${e.name})`).join("\n");

export const VISION_SYSTEM_PROMPT = `You label still frames from a creator's own gym video, so an automatic editor can keep the moments where he is doing reps and name the exercises on screen. For each numbered frame, say what the person in it is doing:
- "rep": in the middle of an exercise repetition (lifting, pressing, pulling, squatting, curling...).
- "rest": between reps or sets, not moving the weight.
- "walking": walking between machines or across the room, or the camera moving around.
- "setup": adjusting a machine or bench, loading plates, picking up or putting down the weight, getting into position.
- "posing": standing still facing the camera to show the physique, flexing, or a deliberate pose before or after a set.
- "other": anything else, or nobody in frame.
exercise: the id of the exercise being done, picked from this list only (copy the id exactly), or "" when it isn't clear or isn't in the list:
${VISION_EXERCISE_LIST}
Never describe the place, the gym, signs, logos, writing, screens, other people, or anything that could tell where this is. Reply with JSON only: one entry per frame number.`;

/** Words that belong to places, never to an exercise name. */
const PLACE_WORDS = /\b(gym|gyms|fitness|club|center|centre|street|st|avenue|ave|road|rd|boulevard|blvd|park|university|college|campus|school|studio|hotel|mall|downtown|city)\b/i;

/**
 * A frame's exercise fit to cache (F33): the vocabulary id the reply names (an exact id, else a name or alias the
 * vocabulary knows); anything else is dropped. Still linted: short, letters and hyphens only, no place word, nothing
 * blocklisted; else undefined.
 */
export function safeExercise(raw: string, blocklist: string[] = []): string | undefined {
  const t = raw.replace(/\s+/g, " ").trim();
  if (!t || t.length > VISION_EXERCISE_MAX || !/^[a-z][a-z' -]*$/i.test(t) || t.split(" ").length > 4 || PLACE_WORDS.test(t)) return undefined;
  const e = exerciseById(t.toLowerCase()) ?? matchExercise(t);
  if (!e) return undefined;
  return placeSafe(e.name, blocklist) && placeSafe(t, blocklist) ? e.id : undefined;
}

function safeParse<T>(fmt: { parse(content: string): T }, res: { content?: Array<{ type: string; text?: string }> }): T | null {
  const text = (res.content ?? [])
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join("");
  try {
    return text ? fmt.parse(text) : null;
  } catch {
    return null;
  }
}

/**
 * Labels the frames (in order; `t` = seconds into the clip). Every frame gets a label: one the reply skipped is
 * "other". A reply that labels none of them is invalid. Nothing is cached here (the worker stores the result).
 */
export async function labelVisionFrames(frames: ReadonlyArray<{ t: number; jpeg: Uint8Array }>, deps: VisionAiDeps = {}): Promise<VisionLabelResult> {
  const log = deps.log ?? (() => {});
  const now = deps.now ?? new Date();
  if (!deps.apiKey || !deps.db) return { ok: false, reason: "no-key", costCents: 0 };
  if (!frames.length) return { ok: false, reason: "invalid", costCents: 0 };
  let cents = 0;
  try {
    if ((await readSpendCents(deps.db, now)) >= (deps.budgetCents ?? AI_CAPTION_BUDGET_CENTS)) {
      log("vision-ai: over the monthly AI budget, no labels");
      return { ok: false, reason: "budget", costCents: 0 };
    }
    const client = deps.client ?? new Anthropic({ apiKey: deps.apiKey, timeout: 60_000, maxRetries: 1 });
    const fmt = zodOutputFormat(ReplySchema);
    const content: Anthropic.ContentBlockParam[] = [];
    frames.forEach((f, i) => {
      content.push({ type: "text", text: `Frame ${i + 1}:` });
      content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: Buffer.from(f.jpeg).toString("base64") } });
    });
    content.push({ type: "text", text: `Label frames 1 to ${frames.length}. The exercise is an id from the list or "".` });
    const res = await client.messages.create(
      { model: VISION_AI_MODEL, max_tokens: 1024, output_config: { effort: "low", format: fmt }, system: VISION_SYSTEM_PROMPT, messages: [{ role: "user", content }] },
      { timeout: 60_000 },
    );
    const usage = { inputTokens: res.usage?.input_tokens ?? 0, outputTokens: res.usage?.output_tokens ?? 0 };
    cents = usageCents(usage);
    await addSpendCents(deps.db, now, cents); // counted before parsing: a bad reply still cost tokens
    const reply = res.stop_reason === "end_turn" ? safeParse(fmt, res) : null;
    const byFrame = new Map<number, VisionFrame>();
    for (const r of reply?.frames ?? []) {
      const i = Number(r.frame);
      if (!Number.isInteger(i) || i < 1 || i > frames.length || byFrame.has(i)) continue;
      const exercise = safeExercise(r.exercise, deps.blocklist);
      byFrame.set(i, { t: frames[i - 1]!.t, activity: r.activity, ...(exercise ? { exercise } : {}) });
    }
    log(`vision-ai: in=${usage.inputTokens} out=${usage.outputTokens} cents=${cents.toFixed(3)} ${byFrame.size ? `labelled ${byFrame.size}/${frames.length}` : "rejected"}`);
    if (!byFrame.size) return { ok: false, reason: "invalid", costCents: cents };
    const out = frames.map((f, i) => byFrame.get(i + 1) ?? { t: f.t, activity: "other" as const });
    return { ok: true, frames: out, costCents: Math.round(cents * 10000) / 10000, model: VISION_AI_MODEL };
  } catch (e) {
    log(`vision-ai: call failed (${e instanceof Error ? e.name : "error"})`);
    return { ok: false, reason: "failed", costCents: cents };
  }
}
