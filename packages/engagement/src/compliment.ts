// Flirty or complimentary comments ("you're so hot", "fine af", heart-eyes, emoji-only) get the short
// thumbs-up reply on live platforms (creator's request, 2026-12-03). Deterministic pre-rule: it runs after
// preRules (which already flags questions, links, whereabouts, business, blocklist, threats, promo), and
// before any model. It only ever *adds* an automatic reply to a comment that used to go to the model; anything
// explicit, hostile, negated, money/trading related or long falls through (returns null) to the model/flag path.
import { NEGATIVE_WORDS, SENSITIVE_WORDS } from "./triage-rules.js";
import type { InboundComment, TriageResult } from "./types.js";

export const THUMBS_UP = "👍";
export const COMPLIMENT_MAX_WORDS = 8;
export const COMPLIMENT_MAX_CHARS = 80;

const norm = (s: string) => s.replace(/[‘’ʼ]/g, "'").trim();

/** Emoji that make a comment hostile or explicit: never thumbs-up (the comment goes to the model/flag path as before). */
const BLOCKED_EMOJI = /🖕|🤮|🤢|🤡|💩|👎|🙄|😒|☠|💀|🍆|🔞|🍌|🔪|🔫|💣|🤬|😡|😠|🚫/u;
/** Explicit, solicitation, contact-taking and "I'd…" phrasing. A hit means "not just a compliment". */
const EXPLICIT = new RegExp(
  [
    String.raw`\b(?:sex|sexual|nudes?|naked|nsfw|onlyfans|porn|horny|fuck\w*|fck\w*|suck\w*|dick|cock|pussy|tits?|boobs?|ass|butt|cum|bang|smash|lick|thot|slut|whore|bitch|hoe|daddy|zaddy|mommy|kinky|fetish|erotic|hook\s?up|one night)\b`,
    String.raw`\b(?:send|show|share|drop|post)\s+(?:me\s+)?(?:pics?|pictures?|photos?|nudes?|more|feet|body)\b`,
    String.raw`\b(?:dm|inbox|snap|add|text|call|message|hmu|contact)\s+(?:me|us)\b|\bmy\s+(?:snap|insta|ig|number|onlyfans|of|page|profile)\b|\b(?:snap|snapchat|insta|whatsapp|telegram|kik|discord|number)\b`,
    String.raw`\b(?:come\s+over|sleep\s+with|date\s+me|take\s+me|let\s+me|i\s+(?:want|need|wanna|would|will|can)|i'?d|id|wud|would|wanna|want\s+to|need\s+you|give\s+me|do\s+me|be\s+mine|be\s+my)\b`,
    String.raw`\b(?:mom|mum|mother|sister|wife|girlfriend|gf|daughter|kid|kids|son|gay|fag\w*|homo|trans|simp)\b`,
    // money / trading talk: never answer with a thumbs-up (voice.md: no trading talk)
    String.raw`[$€£]|\b(?:trad(?:e|es|ing|er|ers)|signals?|profits?|crypto|invest\w*|forex|btc|bitcoin|money|rich|funded|prop\s?firm|entry|payouts?|loans?|cash|stocks?|options|futures|pnl|p&l)\b`,
    // negation or sarcasm
    String.raw`\b(?:not|isn'?t|aren'?t|ain'?t|wasn'?t|never|nah|nope|no|dont|don'?t|can'?t|cant|if\s+only|lol\s+no|jk|just\s+kidding|ew+|eww+|yikes|sure|whatever|nobody)\b`,
  ].join("|"),
  "iu",
);
const LINKISH = /http|www\.|\.com|t\.me|wa\.me|linktr|@/i;

const wordsOf = (t: string) => t.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));

/**
 * Why a thumbs-up must NOT be used for this text (null = nothing hostile or explicit found). Also used by
 * postRules to double-check a model that drafted the thumbs-up on its own.
 */
export function thumbsUpBlocker(text: string): string | null {
  const t = norm(text);
  if (t.includes("?")) return "question";
  if (LINKISH.test(t)) return "link or handle";
  if (BLOCKED_EMOJI.test(t)) return "hostile or explicit emoji";
  if (EXPLICIT.test(t)) return "explicit, contact, money or negated wording";
  if (NEGATIVE_WORDS.test(t)) return "negative wording";
  if (SENSITIVE_WORDS.test(t)) return "sensitive topic";
  return null;
}

const ADJ = String.raw`(?:hot|hotter|fine|fyne|sexy|cute|gorgeous|handsome|beautiful|stunning|attractive|fit|dreamy|pretty|cool)`;
const INTENS = String.raw`(?:so+|too|very|super|damn|dam|mad|real|really|hella|kinda|extra|omg)`;
const COMPLIMENT_PHRASES: RegExp[] = [
  new RegExp(String.raw`\b${INTENS}\s+${ADJ}\b`, "i"),
  new RegExp(String.raw`\b${ADJ}\s+(?:af|asf|as\s+hell|as\s+heck)\b`, "i"),
  new RegExp(String.raw`\b(?:you|u|ur|you're|youre|you\s+are|u\s+are|u\s+r|u're)\s+(?:so+\s+|too\s+|really\s+|very\s+|looking\s+)?(?:${ADJ}|a\s+snack|a\s+(?:10|ten)|my\s+crush)\b`, "i"),
  new RegExp(String.raw`\b(?:you|u)\s+(?:look|looking|looks)\s+(?:so\s+)?${ADJ}\b`, "i"),
  /\b(?:hottie|hunk|eye\s+candy|my\s+crush|marry\s+me|crush\s+on\s+(?:you|u)|drooling|drool|thirsty|stunning|gorgeous|handsome|sexy|babe|bae|snack|10\/10)\b/i,
];
/** With a word or two next to it ("omg 😍"). 🔥 and 😉 are left out: "clean form 🔥" is workout praise for the model/pool path. */
const COMPLIMENT_EMOJI = /😍|🥰|😘|🤤|👅|💦|🍑|😏|🥵|😻|💋|😋|🤩/u;

/** Only pictographs/symbols/whitespace/joiners: no letters or digits at all. */
function isEmojiOnly(t: string): boolean {
  return t !== "" && !/[\p{L}\p{N}]/u.test(t) && /\p{Extended_Pictographic}/u.test(t);
}

/**
 * Pure. Returns a ready triage result when the comment is a short flirty/complimentary one (or emoji-only)
 * with nothing hostile in it; otherwise null so the model/flag path decides as before.
 */
export function complimentRule(c: Pick<InboundComment, "text">): TriageResult | null {
  const t = norm(c.text);
  if (t === "" || t.length > COMPLIMENT_MAX_CHARS) return null;
  if (thumbsUpBlocker(t)) return null;
  let why: string | null = null;
  if (isEmojiOnly(t)) why = "emoji-only";
  else {
    if (wordsOf(t).length > COMPLIMENT_MAX_WORDS) return null;
    if (COMPLIMENT_PHRASES.some((re) => re.test(t))) why = "compliment phrase";
    else if (COMPLIMENT_EMOJI.test(t) && wordsOf(t).length <= 2) why = "compliment emoji";
  }
  if (!why) return null;
  return { bucket: "simple_positive", reply: THUMBS_UP, confidence: 1, reasons: [`flirty/complimentary (${why}): thumbs-up`], model: "rules" };
}

/** True when the draft is the fixed thumbs-up (the planner then skips text rotation for it). */
export const isThumbsUp = (reply: string | null | undefined): boolean => reply?.trim() === THUMBS_UP;
