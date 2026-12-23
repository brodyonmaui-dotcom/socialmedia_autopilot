// The transcript of a take as the bench prints it. Pure.
export interface Phrase {
  s: number;
  e: number;
  /** [word, start, end] */
  w: Array<[string, number, number]>;
}
export type Words = Phrase[];

/** The words that are heard in a cut video, at the moment they are heard (the cuts play at real speed). `words`: one transcript, or one per clip id. Pure. */
export function captionWords(words: Words | ReadonlyMap<string, Words>, clips: ReadonlyArray<{ inS: number; outS: number; mediaId?: string }>): Array<[string, number, number]> {
  const ms = (n: number) => Math.round(n * 1000) / 1000;
  const out: Array<[string, number, number]> = [];
  let at = 0;
  for (const c of clips) {
    const heard: Words = words instanceof Map ? (words.get(c.mediaId ?? "") ?? []) : (words as Words);
    for (const [t, s, e] of heard.flatMap((p) => p.w)) {
      const mid = (s + e) / 2;
      if (mid < c.inS || mid >= c.outS || !t.trim()) continue;
      const from = ms(at + Math.max(s, c.inS) - c.inS);
      out.push([t.trim(), from, ms(Math.max(from + 0.05, at + Math.min(e, c.outS) - c.inS))]);
    }
    at += c.outS - c.inS;
  }
  return out;
}

const clock = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/** Words with their start times, one line per phrase, between two moments. */
export function formatWords(words: Words, from = 0, to = Infinity): string[] {
  return words
    .map((p) => ({ ...p, w: p.w.filter(([, s, e]) => e > from && s < to) }))
    .filter((p) => p.w.length)
    .map((p) => `[${p.w[0]![1].toFixed(2)}-${p.w[p.w.length - 1]![2].toFixed(2)}] ${p.w.map(([t, s]) => `${t}@${s.toFixed(2)}`).join(" ")}`);
}

/** A whole long take to read through: start in seconds (and minutes), then the words. A pause of 1.5 s+ is marked. */
export function phrases(words: Words): string[] {
  return words.map((p, i) => {
    const gap = i ? p.s - words[i - 1]!.e : 0;
    return `${gap >= 1.5 ? `(${gap.toFixed(1)} s pause)\n` : ""}${Math.floor(p.s)} (${clock(p.s)}) ${p.w.map(([t]) => t).join(" ")}`;
  });
}
