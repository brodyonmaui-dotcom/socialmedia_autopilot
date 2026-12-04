// F33 "learn a template from examples", the optional text reading (only with ANTHROPIC_API_KEY): a few frames of an
// example video (other creators' videos, already stripped of metadata; frames grabbed at the cuts) → per frame the
// vertical centres of the text overlays, so the template learns where titles and labels sit. Never the words: the
// prompt asks for positions only and nothing else is kept. Haiku 5.5, JSON only, zod-validated, counted in the shared
// monthly cap (ai_caption_spend_<YYYY-MM>) even when the reply can't be used. Never throws, never logs the key.
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { addSpendCents, AI_CAPTION_BUDGET_CENTS, CAPTION_MODEL, readSpendCents, usageCents, type CaptionDb } from "./caption-ai.js";

export const FRAME_TEXT_MODEL = CAPTION_MODEL; // claude-haiku-5-5

export interface FrameTextDeps {
  apiKey?: string;
  db?: CaptionDb;
  now?: Date;
  log?: (line: string) => void;
  client?: Pick<Anthropic, "messages">;
  budgetCents?: number;
}

export type FrameTextResult = { ok: true; frames: Array<{ t: number; ys: number[] }>; costCents: number } | { ok: false; reason: "no-key" | "budget" | "invalid" | "failed"; costCents: number };

const ReplySchema = z.object({ frames: z.array(z.object({ frame: z.number(), texts: z.array(z.object({ y: z.number() })) })) });

export const FRAME_TEXT_SYSTEM_PROMPT = `You look at still frames of a short vertical video and report where text overlays sit, so an editor can copy the layout. For each numbered frame, list every block of text drawn over the video (titles, labels, captions burned into the picture) with "y": the vertical centre of the block as a share of the frame height (0 = top edge, 1 = bottom edge). Ignore the app's own buttons and anything that is part of the scene (signs, screens, clothing). Do not transcribe or describe the text, the people or the place. Reply with JSON only: one entry per frame number; "texts": [] when there is none.`;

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

/** Reads the text positions of the frames (in order; `t` = seconds into the example). Positions only, clamped 0..1. */
export async function readFrameTexts(frames: ReadonlyArray<{ t: number; jpeg: Uint8Array }>, deps: FrameTextDeps = {}): Promise<FrameTextResult> {
  const log = deps.log ?? (() => {});
  const now = deps.now ?? new Date();
  if (!deps.apiKey || !deps.db) return { ok: false, reason: "no-key", costCents: 0 };
  if (!frames.length) return { ok: false, reason: "invalid", costCents: 0 };
  let cents = 0;
  try {
    if ((await readSpendCents(deps.db, now)) >= (deps.budgetCents ?? AI_CAPTION_BUDGET_CENTS)) return { ok: false, reason: "budget", costCents: 0 };
    const client = deps.client ?? new Anthropic({ apiKey: deps.apiKey, timeout: 60_000, maxRetries: 1 });
    const fmt = zodOutputFormat(ReplySchema);
    const content: Anthropic.ContentBlockParam[] = [];
    frames.forEach((f, i) => {
      content.push({ type: "text", text: `Frame ${i + 1}:` });
      content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: Buffer.from(f.jpeg).toString("base64") } });
    });
    content.push({ type: "text", text: `Report frames 1 to ${frames.length}.` });
    const res = await client.messages.create(
      { model: FRAME_TEXT_MODEL, max_tokens: 1024, output_config: { effort: "low", format: fmt }, system: FRAME_TEXT_SYSTEM_PROMPT, messages: [{ role: "user", content }] },
      { timeout: 60_000 },
    );
    const usage = { inputTokens: res.usage?.input_tokens ?? 0, outputTokens: res.usage?.output_tokens ?? 0 };
    cents = usageCents(usage);
    await addSpendCents(deps.db, now, cents);
    const reply = res.stop_reason === "end_turn" ? safeParse(fmt, res) : null;
    const by = new Map<number, number[]>();
    for (const r of reply?.frames ?? []) {
      const i = Number(r.frame);
      if (!Number.isInteger(i) || i < 1 || i > frames.length || by.has(i)) continue;
      by.set(i, r.texts.map((x) => Number(x.y)).filter((y) => Number.isFinite(y) && y >= 0 && y <= 1).map((y) => Math.round(y * 100) / 100).slice(0, 8));
    }
    log(`frame-text-ai: in=${usage.inputTokens} out=${usage.outputTokens} cents=${cents.toFixed(3)} ${by.size ? `read ${by.size}/${frames.length}` : "rejected"}`);
    if (!by.size) return { ok: false, reason: "invalid", costCents: cents };
    return { ok: true, frames: frames.map((f, i) => ({ t: f.t, ys: by.get(i + 1) ?? [] })), costCents: Math.round(cents * 10000) / 10000 };
  } catch (e) {
    log(`frame-text-ai: call failed (${e instanceof Error ? e.name : "error"})`);
    return { ok: false, reason: "failed", costCents: cents };
  }
}
