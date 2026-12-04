import { describe, expect, it } from "vitest";
import { ALLOWED_WORD_COUNT, COMPLIMENT_WORDS, ADDRESS_WORDS, EMOJI_ONLY_EXTRA, INTENSIFIER_WORDS, POSITIVE_EMOJI, complimentRule, isThumbsUp, thumbsUpBlocker, THUMBS_UP } from "../compliment.js";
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

describe("complimentRule: strict allowlist", () => {
  it.each([
    "ur so hot", "you're so hot", "youre sooo hot", "fine af", "fine af 🔥", "hot af", "so fine", "goals", "so built bro 💪", "damn you fine",
    "looking good", "looking great king", "gorgeous", "handsome man", "ur so cute 😍", "omg 😍", "Wow!!", "so jacked, bro", "lowkey sexy", "ngl ur hot fr",
    "😍😍", "🥵💦", "🤤", "💦", "👀🔥", "❤️‍🔥", "😍🥰😘", "🔥🔥🔥", "💯", "👑", "🫡",
  ])("%s → 👍", (text) => {
    expect(decide(text)).toMatchObject({ bucket: "simple_positive", reply: THUMBS_UP, model: "rules", confidence: 1 });
  });

  it.each([
    // reviewer's examples: ages, minors, threats, slurs, contact, payment, drugs
    "so hot im 14", "im 13 and ur so cute", "ur so hot jailbait", "so hot schoolgirl", "so hot gonna rape", "ima kidnap u", "ur so hot i stalk u",
    "so hot i'm outside", "ur so hot nigga", "so hot n1gger", "so hot retard", "ur hot retarded", "so hot tranny", "ur so hot how old are u", "slide in my dms",
    "pm me", "follow me", "sub to me", "cashapp me", "venmo", "paypal", "so hot 💲", "ur so fit steroids", "so fit 💉", "so hot on roids",
    // emoji combos
    "👉👌", "🫦💦", "👅💦", "🌭", "💰💰", "🤑", "💸", "📈", "💉💉", "🧢", "🤥", "🐷", "🐒", "🦍", "🍆", "🍑", "🍑🔥", "🔥🍆", "😍🖕", "🤮", "🤡", "👎", "🔞", "💀", "😂", "🙏", "✊", "😏",
    // risky emoji never next to words
    "so hot 💦", "ur hot 🥵", "ur hot 🤤", "so hot 👀",
    // unknown words / near misses / explicit / hostile / questions / links / money / long / empty
    "you're so hot send nudes", "so hot, dm me", "hot af, add my snap", "fine af i want you", "i'd hit that", "so hot 🍆", "hot af onlyfans?", "fine af, what's your number",
    "you're not hot", "so hot... not", "hot af jk", "ugly af", "fake 😍", "fine af lol no", "so hot @somepage", "ur so hot www.spam.com", "so hot, where do you live?",
    "how do you train?", "hot af, signals?", "hot af $500", "fine af crypto", "your mom is so hot", "so hot rip", "great video", "clean form", "queen energy",
    "so", "bro", "man", "so very", "af", "good", "great", "looking", "looking hot", "great looking", "10/10", "hot #1", "so hot ❤️‍👩", "ur so hot 💅", "🔥 great video",
    "", "!!!", "...", "ur so hot and I really wish I could train like you every single day of the week", "hot hot hot hot hot hot hot hot hot",
  ])("not a thumbs-up: %s", (text) => {
    expect(decide(text)).toBeNull();
    expect(thumbsUpBlocker(text)).not.toBeNull();
  });

  it("preRules still wins", () => {
    for (const t of ["ur so hot, where is this?", "so hot https://x.co", "hot af, collab?"]) expect(preRules(c(t), [])).not.toBeNull();
    expect(preRules(c("😍", { isOwn: true }), [])).toMatchObject({ bucket: "flag", reason: "own comment" });
  });

  it("allowlist sizes", () => {
    expect(ADDRESS_WORDS.size).toBe(10);
    expect(INTENSIFIER_WORDS.size).toBe(13);
    expect(COMPLIMENT_WORDS.size).toBe(27);
    expect(ALLOWED_WORD_COUNT).toBe(53);
    expect(POSITIVE_EMOJI.length).toBe(27);
    expect(EMOJI_ONLY_EXTRA.length).toBe(5);
    expect(isThumbsUp(" 👍 ")).toBe(true);
  });

  it("fuzz: 1,000 combos of allowed tokens plus one random non-allowed token/emoji never get 👍", () => {
    let seed = 12345;
    const rnd = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
    const pick = <T,>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)]!;
    const good = [...ADDRESS_WORDS, ...INTENSIFIER_WORDS, ...COMPLIMENT_WORDS, ...POSITIVE_EMOJI];
    const bad = [
      "send", "pics", "nudes", "dm", "pm", "slide", "follow", "sub", "venmo", "cashapp", "paypal", "onlyfans", "snap", "kill", "rape", "stalk", "school", "teen", "kid", "14", "im", "old", "age",
      "how", "what", "why", "where", "who", "not", "no", "never", "lol", "jk", "steroids", "roids", "nigga", "retard", "tranny", "faggot", "bitch", "slut", "mom", "pizza", "random", "queen", "babe", "daddy", "baby", "girl", "boy",
      "@x", "#tag", "$$", "?", "http://a.b", "1", "10/10", "💲", "💉", "🍆", "🍑", "🫦", "👅", "🌭", "👉", "👌", "✊", "💰", "🤑", "💸", "📈", "🧢", "🤥", "🐷", "🐒", "🦍", "🖕", "💀", "😂", "🙏", "😏", "💅", "🔞",
    ];
    for (let i = 0; i < 1000; i++) {
      const toks = Array.from({ length: 1 + Math.floor(rnd() * 5) }, () => pick(good));
      toks.splice(Math.floor(rnd() * (toks.length + 1)), 0, pick(bad));
      const text = toks.join(rnd() < 0.5 ? " " : "");
      expect(complimentRule({ text }), text).toBeNull();
    }
  });
});

describe("postRules: a model-proposed 👍 must pass the same allowlist", () => {
  const model = (reply: string | null, extra: Partial<TriageResult> = {}): TriageResult => ({ bucket: "simple_positive", reply, confidence: 0.9, reasons: ["flirty"], model: "m", ...extra });
  it("allows it on an allowlisted comment", () => {
    expect(postRules(model(THUMBS_UP), c("ur so hot 😍"), [])).toMatchObject({ bucket: "simple_positive", reply: THUMBS_UP });
  });
  it.each(["so hot im 14", "ur so hot jailbait", "pm me", "ur so fit steroids", "🍆", "queen energy 💅", "send nudes 😍", "so hot, signals?", "you're not hot"])("flags a model 👍 for %s", (text) => {
    expect(postRules(model(THUMBS_UP), c(text), [])).toMatchObject({ bucket: "flag" });
  });
  it("flags low confidence or a refusal; other one-word replies still flag", () => {
    expect(postRules(model(THUMBS_UP, { confidence: 0.4 }), c("😍"), []).bucket).toBe("flag");
    expect(postRules(model(THUMBS_UP, { refused: true }), c("😍"), []).bucket).toBe("flag");
    expect(postRules(model("Thanks"), c("😍"), []).bucket).toBe("flag");
  });
});

describe("planner: fixed thumbs-up", () => {
  const result = complimentRule({ text: "😍" })!;
  it("no text rotation, but the per-person window still applies", async () => {
    const store = new MemoryEngagementStore();
    for (let i = 0; i < 5; i++) store.addAction({ platform: "tiktok", platformCommentId: `old-${i}`, authorId: `other-${i}`, text: THUMBS_UP, status: "sent", sentAt: new Date(NOW.getTime() - 3_600_000).toISOString() });
    expect(await planActions(c("😍"), result, DEFAULT_ENGAGEMENT, store, NOW)).toEqual([{ kind: "reply", text: THUMBS_UP, notBefore: new Date(NOW.getTime() + 10 * 60_000).toISOString() }]);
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
