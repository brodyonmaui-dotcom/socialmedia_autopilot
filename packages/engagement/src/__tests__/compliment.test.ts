import { describe, expect, it } from "vitest";
import { complimentRule, isThumbsUp, thumbsUpBlocker, THUMBS_UP } from "../compliment.js";
import { MemoryEngagementStore } from "../testing/fake-store.js";
import { planActions } from "../planner.js";
import { postRules, preRules } from "../rules.js";
import { DEFAULT_ENGAGEMENT } from "../settings.js";
import type { InboundComment, TriageResult } from "../types.js";

const NOW = new Date("2026-12-03T12:00:00Z");
const c = (text: string, p: Partial<InboundComment> = {}): InboundComment => ({
  platform: "tiktok",
  platformCommentId: `c-${text}`,
  platformMediaId: "m",
  authorId: "fan-1",
  text,
  createdAt: "2026-12-03T11:00:00.000Z",
  isOwn: false,
  ownRepliesInThread: [],
  ...p,
});
/** What the worker does before any model: preRules first, then the compliment rule. */
const decide = (text: string) => (preRules(c(text), []) ? null : complimentRule(c(text)));

describe("complimentRule: thumbs-up for flirty or complimentary comments", () => {
  it.each([
    "you're so hot",
    "youre so hot",
    "You are so fine",
    "fine af",
    "hot af 😍",
    "so fine",
    "damn you fine",
  ])("phrase %s → 👍", (text) => {
    expect(decide(text)).toMatchObject({ bucket: "simple_positive", reply: THUMBS_UP, model: "rules", confidence: 1 });
  });

  it.each(["😍", "😍😍😍", "🤤", "👅", "💦", "🔥🔥", "🍑", "😘😘", "🥵🔥", "😂", "❤️", "🙏🙏", "💯", "😍 🔥"])("emoji-only %s → 👍", (text) => {
    expect(decide(text)).toMatchObject({ reply: THUMBS_UP, bucket: "simple_positive" });
  });

  it.each(["omg 😍", "gorgeous", "handsome man", "marry me", "eye candy", "you're a snack", "sexy"])("short compliment %s → 👍", (text) => {
    expect(decide(text)?.reply).toBe(THUMBS_UP);
  });

  it.each([
    // explicit requests or solicitation
    "you're so hot send nudes",
    "so hot, dm me",
    "hot af, add my snap",
    "fine af i want you",
    "you're so hot i'd hit that",
    "so hot 🍆",
    "🍑🍆💦",
    "🔞",
    "hot af onlyfans?",
    "fine af, what's your number",
    "you're so sexy show me more",
    // hostile or sarcastic
    "you're so hot 🤡",
    "fine af lol no",
    "😍🖕",
    "🤮🤮",
    "👎",
    "you're not hot",
    "so hot... not",
    "hot af jk",
    "ugly af",
    "fake 😍",
    // links, handles, questions, money
    "you're so hot www.spam.com",
    "so hot @somepage check us out",
    "you're so hot, where do you live?",
    "so hot, how do you train?",
    "fine af, what stock should I buy",
    "hot af, signals?",
    "hot af $500 profit",
    "fine af crypto",
    // relatives, sensitive, too long, nothing complimentary
    "your mom is so hot",
    "so hot rip",
    "you're so hot and I really wish I could train like you every single day of the week",
    "great video",
    "",
    "!!!",
    "...",
  ])("not a thumbs-up: %s", (text) => {
    expect(decide(text)).toBeNull();
  });

  it("preRules wins: questions, links, whereabouts and business never reach the rule", () => {
    for (const t of ["you're so hot, where is this?", "so hot https://x.co", "hot af, collab?", "fine af, which gym"]) {
      expect(preRules(c(t), [])).not.toBeNull();
    }
  });

  it("own comments are never decided here", () => {
    expect(preRules(c("😍", { isOwn: true }), [])).toMatchObject({ bucket: "flag", reason: "own comment" });
  });

  it("thumbsUpBlocker explains itself", () => {
    expect(thumbsUpBlocker("😍")).toBeNull();
    expect(thumbsUpBlocker("send nudes")).toMatch(/explicit/);
    expect(thumbsUpBlocker("🖕")).toMatch(/emoji/);
    expect(isThumbsUp(" 👍 ")).toBe(true);
    expect(isThumbsUp("Appreciate you man")).toBe(false);
  });
});

describe("postRules keeps the safety around a model-drafted thumbs-up", () => {
  const model = (reply: string | null, extra: Partial<TriageResult> = {}): TriageResult => ({ bucket: "simple_positive", reply, confidence: 0.9, reasons: ["flirty"], model: "m", ...extra });
  it("allows the thumbs-up (0 words) on a clean comment", () => {
    expect(postRules(model(THUMBS_UP), c("you're so hot 😍"), [])).toMatchObject({ bucket: "simple_positive", reply: THUMBS_UP });
  });
  it.each(["send nudes 😍", "🖕", "so hot, signals?", "you're not hot"])("flags a model thumbs-up for %s", (text) => {
    expect(postRules(model(THUMBS_UP), c(text), [])).toMatchObject({ bucket: "flag" });
  });
  it("flags low confidence or a refusal", () => {
    expect(postRules(model(THUMBS_UP, { confidence: 0.4 }), c("😍"), []).bucket).toBe("flag");
    expect(postRules(model(THUMBS_UP, { refused: true }), c("😍"), []).bucket).toBe("flag");
  });
  it("other one-word replies still flag (length rule unchanged)", () => {
    expect(postRules(model("Thanks"), c("😍"), []).bucket).toBe("flag");
  });
});

describe("planner: fixed thumbs-up", () => {
  const result = complimentRule({ text: "😍" })!;
  it("plans the 👍 even after recent/author/overused 👍 (no text rotation), but the per-person window still applies", async () => {
    const store = new MemoryEngagementStore();
    for (let i = 0; i < 5; i++) store.addAction({ platform: "tiktok", platformCommentId: `old-${i}`, authorId: `other-${i}`, text: THUMBS_UP, status: "sent", sentAt: new Date(NOW.getTime() - 3_600_000).toISOString() });
    const a = await planActions(c("😍"), result, DEFAULT_ENGAGEMENT, store, NOW);
    expect(a).toEqual([{ kind: "reply", text: THUMBS_UP, notBefore: new Date(NOW.getTime() + 10 * 60_000).toISOString() }]);

    store.addAction({ platform: "tiktok", platformCommentId: "same", authorId: "fan-1", text: THUMBS_UP, status: "sent", sentAt: new Date(NOW.getTime() - 3_600_000).toISOString() });
    expect(await planActions(c("🔥"), result, DEFAULT_ENGAGEMENT, store, NOW)).toEqual([{ kind: "none", reason: "per-person limit" }]);
  });
  it("respects mode off and human takeover", async () => {
    const store = new MemoryEngagementStore();
    const off = { ...DEFAULT_ENGAGEMENT, mode: { ...DEFAULT_ENGAGEMENT.mode, tiktok: "off" as const } };
    expect(await planActions(c("😍"), result, off, store, NOW)).toEqual([{ kind: "none", reason: "mode off" }]);
    const own = c("😍", { ownRepliesInThread: [{ platformCommentId: "x", text: "hi", createdAt: "2026-12-03T11:30:00Z" }] });
    expect(await planActions(own, result, DEFAULT_ENGAGEMENT, store, NOW)).toEqual([{ kind: "none", reason: "human replied" }]);
  });
});
