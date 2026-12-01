/**
 * Hook text for auto edits (F27): a small bank per type in the docs/voice.md voice (calm, dry, a little
 * self-deprecating; no hype, no exclamation marks, no numbers he didn't give, never a place). Pure and import-free.
 * Every line is checked against the caption lint's privacy and tone rules in
 * packages/research/src/__tests__/edit-hooks.test.ts.
 */

export const HOOK_BANK = {
  workout: [
    "No ego, just reps",
    "Just stacking days…",
    "Same plan, another day",
    "Quiet session, honest reps",
    "Slow reps, no shortcuts",
    "Nothing fancy, just work",
    "Showing up again…",
    "Another set in the bank",
    "Form first, ego later",
    "Not pretty, but it counts",
    "Another session, no hype",
    "Rest, repeat, same plan…",
  ],
  physique: [
    "Check-in, nothing new…",
    "Progress check, slowly",
    "Still a work in progress…",
    "Slow progress is still progress",
    "Checking in, no filter",
    "Same routine, small changes",
    "Not there yet…",
    "Quick check-in",
    "Check-in, same as always…",
    "Getting there, slowly…",
  ],
} as const satisfies Record<"workout" | "physique", readonly string[]>;

/** mulberry32: a tiny deterministic PRNG (the planner uses the same one). */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/**
 * A hook line for this type and seed that isn't in `recent` (texts of recent edits, newest first). When every line
 * was used recently, the one used longest ago comes back. Deterministic for (type, seed, recent).
 */
export function hookFor(type: "workout" | "physique", seed: number, recent: readonly string[] = []): string {
  const bank = HOOK_BANK[type];
  const seen = recent.map(norm);
  const fresh = bank.filter((h) => !seen.includes(norm(h)));
  if (fresh.length) return fresh[Math.floor(seededRandom(seed)() * fresh.length)]!;
  // All used: the one whose last use is oldest (largest index in the newest-first list).
  return [...bank].sort((a, b) => seen.indexOf(norm(b)) - seen.indexOf(norm(a)))[0]!;
}
