import { describe, expect, it } from "vitest";
import { spendKey, type CaptionDb } from "../auto/caption-ai.js";
import { FRAME_TEXT_SYSTEM_PROMPT, readFrameTexts } from "../auto/frame-text-ai.js";

/** F33 template learning, the optional text reading: positions only (never the words), counted in the shared cap. */
function fakeDb(initial: Record<string, number> = {}): CaptionDb & { data: Record<string, number> } {
  const data = { ...initial };
  return {
    data,
    async query(sql: string, params: unknown[] = []) {
      if (/^select value from settings/i.test(sql)) return { rows: (params[0] as string) in data ? [{ value: data[params[0] as string] }] : [] };
      if (/insert into settings/i.test(sql)) {
        data[params[0] as string] = (data[params[0] as string] ?? 0) + Number(params[1]);
        return { rows: [] };
      }
      return { rows: [] };
    },
  };
}
const NOW = new Date("2026-12-03T12:00:00Z");
const client = (reply: unknown) =>
  ({ messages: { create: async () => ({ stop_reason: "end_turn", usage: { input_tokens: 900, output_tokens: 60 }, content: [{ type: "text", text: typeof reply === "string" ? reply : JSON.stringify(reply) }] }) } }) as never;
const frames = [0.5, 4, 8].map((t) => ({ t, jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]) }));

describe("readFrameTexts (fake client)", () => {
  it("text heights per frame, clamped 0..1; a skipped frame has none; spend counted", async () => {
    const db = fakeDb();
    const r = await readFrameTexts(frames, { apiKey: "k", db, now: NOW, client: client({ frames: [{ frame: 1, texts: [{ y: 0.46 }] }, { frame: 2, texts: [{ y: 0.8 }, { y: 1.7 }] }] }) });
    expect(r).toEqual({ ok: true, costCents: expect.any(Number), frames: [{ t: 0.5, ys: [0.46] }, { t: 4, ys: [0.8] }, { t: 8, ys: [] }] });
    expect(db.data[spendKey(NOW)]).toBeGreaterThan(0);
    expect(FRAME_TEXT_SYSTEM_PROMPT).toMatch(/Do not transcribe/);
  });

  it("no key / over the cap: no call; a bad reply: invalid (still counted)", async () => {
    let called = false;
    const spy = { messages: { create: async () => { called = true; return {}; } } } as never;
    expect(await readFrameTexts(frames, { db: fakeDb(), client: spy })).toMatchObject({ ok: false, reason: "no-key" });
    expect(await readFrameTexts(frames, { apiKey: "k", db: fakeDb({ [spendKey(NOW)]: 500 }), now: NOW, client: spy })).toMatchObject({ ok: false, reason: "budget" });
    expect(called).toBe(false);
    const db = fakeDb();
    expect(await readFrameTexts(frames, { apiKey: "k", db, now: NOW, client: client("{nope") })).toMatchObject({ ok: false, reason: "invalid" });
    expect(db.data[spendKey(NOW)]).toBeGreaterThan(0);
  });
});
