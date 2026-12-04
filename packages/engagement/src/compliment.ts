// Flirty or complimentary comments ("ur so hot", "fine af 🔥", "😍😍") get the short thumbs-up reply on live
// platforms (creator's request, 2026-12-03). Safety first: this is a strict ALLOWLIST, not a denylist. After
// normalising, EVERY token must be on a small allowed list (words and emoji); anything else (an unknown word,
// a number, a symbol, any other emoji) means "not a compliment" and the comment falls through to the model /
// Needs you exactly as before. A few hard blockers (minors, violence, slurs, contact/payment, questions,
// negation, drugs) also run first, anywhere in the text, as belt and braces.
// The same check gates a model-proposed thumbs-up (postRules), so the model can never widen it.
import type { InboundComment, TriageResult } from "./types.js";

export const THUMBS_UP = "👍";
export const COMPLIMENT_MAX_WORDS = 8;
export const COMPLIMENT_MAX_EMOJI = 12;
export const COMPLIMENT_MAX_CHARS = 80;

const set = (s: string) => new Set(s.split(/\s+/).filter(Boolean));
export const ADDRESS_WORDS = set("u you ur your you're youre bro man king sir");
export const INTENSIFIER_WORDS = set("so very super too really lowkey actually literally kinda damn dang fr ngl");
export const COMPLIMENT_WORDS = set(
  "hot fine handsome gorgeous cute beautiful sexy attractive stunning goals built jacked ripped shredded huge strong fit aesthetic insane crazy clean perfect wow omg yum yummy damn",
);
/** Safe next to words. */
export const POSITIVE_EMOJI = ["😍", "🥰", "😘", "🤩", "🔥", "💯", "💪", "👏", "🙌", "❤", "🧡", "💛", "💚", "💙", "💜", "🤍", "🖤", "❤‍🔥", "😮", "😳", "🫶", "✨", "⭐", "🌟", "👑", "😎", "🫡"];
/** Allowed only in emoji-only comments (alone or with other allowlisted emoji), never next to words. */
export const EMOJI_ONLY_EXTRA = ["🥵", "🤤", "😋", "💦", "👀"];
const SAFE_EMOJI = new Set(POSITIVE_EMOJI);
const ALL_EMOJI = new Set([...POSITIVE_EMOJI, ...EMOJI_ONLY_EXTRA]);
export const ALLOWED_WORD_COUNT = ADDRESS_WORDS.size + INTENSIFIER_WORDS.size + new Set([...COMPLIMENT_WORDS].filter((w) => !INTENSIFIER_WORDS.has(w))).size + 4; // + af, looking, good, great

// ---- hard blockers (anywhere in the text) ----
const HARD_WORDS = new RegExp(
  String.raw`\b(?:` +
    [
      // minors / age
      "years?", "yrs?", "yo", "y/o", "old", "age", "aged", "school\\w*", "teens?", "teenager", "jailbait", "underage", "minor", "kids?", "child\\w*", "boy", "girl", "baby", "lolita", "grade", "highschool",
      // threats / violence / stalking / presence
      "rape\\w*", "raping", "kill\\w*", "kidnap\\w*", "stalk\\w*", "murder\\w*", "shoot\\w*", "stab\\w*", "bomb\\w*", "hurt\\w*", "beat", "outside", "watch\\w*", "following", "find", "found", "track\\w*", "address", "location", "come", "coming", "see",
      // contact / self-promo / payment
      "dms?", "pms?", "slide", "follow", "sub", "subs", "subscribe", "link", "links", "cash\\s?app", "venmo", "paypal", "zelle", "crypto", "bitcoin", "btc", "onlyfans", "of", "telegram", "whatsapp", "snap\\w*", "insta\\w*", "ig", "kik", "discord", "number", "text", "call", "inbox", "add", "check", "page", "profile", "bio", "money", "pay", "paid", "send", "dm",
      // drugs / steroids
      "steroids?", "roids?", "juice\\w*", "sarms?", "tren", "gear", "drugs?", "cycle", "natty", "doped?", "needle\\w*",
      // questions / negation
      "how", "what", "whats", "why", "when", "where", "who", "which", "whose", "are", "is", "do", "does", "did", "can", "could", "would", "will", "not", "no", "never", "nah", "nope", "isn't", "aren't", "ain't", "don't", "dont", "can't", "cant", "wasn't", "jk", "lol", "lmao",
    ].join("|") +
    String.raw`)\b`,
  "i",
);
/** Letters only, leet mapped, repeats squashed: catches "n1gg3r", "f a g", "r3tard" and friends. A false hit just falls through. */
const SLURS = /n+i+g+(?:a|er|e)|nigg|fag|f+a+g|retard|tard\b|tranny|trann|chink|kike|spic|dyke|coon|wetback|beaner|gook|paki|cunt|whore|slut|bitch|thot|hoe\b|rape|pedo|loli|jailbait|kms|kys/;
const squash = (s: string) =>
  s
    .toLowerCase()
    .replace(/[0]/g, "o")
    .replace(/[1!|]/g, "i")
    .replace(/3/g, "e")
    .replace(/[4@]/g, "a")
    .replace(/[5$]/g, "s")
    .replace(/7/g, "t")
    .replace(/[^a-z]/g, "")
    .replace(/(.)\1+/g, "$1");
const squashKeepDouble = (s: string) => s.toLowerCase().replace(/0/g, "o").replace(/[1!|]/g, "i").replace(/3/g, "e").replace(/[4@]/g, "a").replace(/[5$]/g, "s").replace(/[^a-z]/g, "");

// ---- tokenising ----
const FIRE_HEART = "❤‍🔥";
interface Tokens { words: string[]; emoji: string[]; bad: string | null }
function tokenise(raw: string): Tokens {
  let s = raw.normalize("NFC").replace(/[‘’ʼ]/g, "'").toLowerCase();
  s = s.replace(/❤️?‍🔥/gu, "").replace(/[️\u{1F3FB}-\u{1F3FF}]/gu, "");
  const words: string[] = [];
  const emoji: string[] = [];
  let cur = "";
  const flush = () => { if (cur) words.push(cur); cur = ""; };
  for (const ch of s) {
    if (ch === "") { flush(); emoji.push(FIRE_HEART); }
    else if (/\p{L}/u.test(ch) || (ch === "'" && cur)) cur += ch;
    else if (/\p{Extended_Pictographic}/u.test(ch)) { flush(); emoji.push(ch); }
    else if (/\s/u.test(ch) || /[.,!~*_\-…]/.test(ch)) flush();
    else return { words, emoji, bad: /\p{N}/u.test(ch) ? "number" : ch === "?" ? "question" : "symbol" };
  }
  flush();
  return { words: words.map((w) => w.replace(/'+$/, "")), emoji, bad: null };
}

/** "sooo" → "so", "hottt" → "hot": exact first, then runs of 3+ cut to 2, then all runs cut to 1. */
function canon(w: string, ok: (x: string) => boolean): string | null {
  if (ok(w)) return w;
  const a = w.replace(/(.)\1{2,}/g, "$1$1");
  if (ok(a)) return a;
  const b = w.replace(/(.)\1+/g, "$1");
  return ok(b) ? b : null;
}
const isAllowedWord = (w: string) => ADDRESS_WORDS.has(w) || INTENSIFIER_WORDS.has(w) || COMPLIMENT_WORDS.has(w) || w === "af" || w === "looking" || w === "good" || w === "great";

export type ThumbsCheck = { ok: true; why: "emoji-only" | "compliment" } | { ok: false; reason: string };

/** The single source of truth: may this comment get an automatic thumbs-up? Pure. */
export function thumbsUpCheck(text: string): ThumbsCheck {
  const raw = text.trim();
  if (raw === "") return { ok: false, reason: "empty" };
  if (raw.length > COMPLIMENT_MAX_CHARS) return { ok: false, reason: "too long" };
  const lower = raw.normalize("NFC").replace(/[‘’ʼ]/g, "'").toLowerCase();
  if (/\d/.test(lower)) return { ok: false, reason: "number (possible age)" };
  if (HARD_WORDS.test(lower)) return { ok: false, reason: "blocked word (age, threat, contact, payment, drugs, question or negation)" };
  const sq = squash(lower);
  if (SLURS.test(sq) || SLURS.test(squashKeepDouble(lower))) return { ok: false, reason: "slur or violent wording" };
  const tk = tokenise(raw);
  if (tk.bad) return { ok: false, reason: `not allowed: ${tk.bad}` };
  if (raw.includes("‍") && !/❤️?‍🔥/u.test(raw)) return { ok: false, reason: "not allowed: joined emoji" };
  if (tk.words.length > COMPLIMENT_MAX_WORDS || tk.emoji.length > COMPLIMENT_MAX_EMOJI) return { ok: false, reason: "too long" };
  if (tk.words.length === 0) {
    if (tk.emoji.length === 0) return { ok: false, reason: "no content" };
    return tk.emoji.every((e) => ALL_EMOJI.has(e)) ? { ok: true, why: "emoji-only" } : { ok: false, reason: "emoji not on the allowlist" };
  }
  if (!tk.emoji.every((e) => SAFE_EMOJI.has(e))) return { ok: false, reason: "emoji not allowed next to words" };
  const w: string[] = [];
  for (const t of tk.words) {
    const c = canon(t, isAllowedWord);
    if (c === null) return { ok: false, reason: "word not on the allowlist" };
    w.push(c);
  }
  let compliment = false;
  for (let i = 0; i < w.length; i++) {
    const t = w[i]!;
    const prev = w[i - 1];
    const next = w[i + 1];
    if (t === "af") { if (!prev || !COMPLIMENT_WORDS.has(prev)) return { ok: false, reason: "word not on the allowlist" }; }
    else if (t === "looking") { if (next !== "good" && next !== "great") return { ok: false, reason: "word not on the allowlist" }; compliment = true; }
    else if (t === "good" || t === "great") { if (prev !== "looking") return { ok: false, reason: "word not on the allowlist" }; }
    else if (COMPLIMENT_WORDS.has(t)) compliment = true;
  }
  return compliment || tk.emoji.length > 0 ? { ok: true, why: "compliment" } : { ok: false, reason: "no compliment" };
}

/** Why a thumbs-up must NOT be used for this text (null = allowed). postRules uses it for a model-drafted thumbs-up. */
export const thumbsUpBlocker = (text: string): string | null => {
  const r = thumbsUpCheck(text);
  return r.ok ? null : r.reason;
};

/** Pure. A ready triage result for an allowlisted flirty/complimentary or emoji-only comment; otherwise null (model / flag path as before). */
export function complimentRule(c: Pick<InboundComment, "text">): TriageResult | null {
  const r = thumbsUpCheck(c.text);
  if (!r.ok) return null;
  return { bucket: "simple_positive", reply: THUMBS_UP, confidence: 1, reasons: [`flirty/complimentary (${r.why}): thumbs-up`], model: "rules" };
}

/** True when the draft is the fixed thumbs-up (the planner then skips text rotation for it). */
export const isThumbsUp = (reply: string | null | undefined): boolean => reply?.trim() === THUMBS_UP;
