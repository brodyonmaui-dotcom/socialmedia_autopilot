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

const plain = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}']/gu, "");
const said = (words: Words) => words.flatMap((p) => p.w).filter(([t]) => plain(t));

/** A false start: he stops, then begins the same three words or more again. Without a stop it's nearly always meant that way (8 of 9 in his takes, 2026-12-27). */
export const FALSE_START = { words: 3, pauseS: 0.5, withinS: 12 } as const;
export interface FalseStart {
  /** Where the first attempt begins and where the second one does: taking it out means cutting from `s` to `again`. */
  s: number;
  again: number;
  text: string;
}
export function falseStarts(words: Words): FalseStart[] {
  const w = said(words);
  const key = w.map(([t]) => plain(t));
  const out: FalseStart[] = [];
  for (let j = 1; j < w.length; j++) {
    if (w[j]![1] - w[j - 1]![2] < FALSE_START.pauseS) continue;
    // The nearest attempt before the pause: he may have tried it more than once.
    for (let i = j - 1; i >= 0 && w[j]![1] - w[i]![1] <= FALSE_START.withinS; i--) {
      let same = 0;
      while (i + same < j && j + same < w.length && key[i + same] === key[j + same]) same++;
      if (same < FALSE_START.words) continue;
      out.push({ s: w[i]![1], again: w[j]![1], text: w.slice(i, j).map(([t]) => t).join(" ") });
      break;
    }
  }
  return out;
}

/** Word times are off by about this much, so a cut this close to a word may still be clean. */
const EDGE_S = 0.04;
/** Words a cut goes through: half of it is heard, or half is missing. A place where the next piece just runs on isn't a cut. Pure. */
export function clippedWords(words: ReadonlyMap<string, Words>, clips: ReadonlyArray<{ inS: number; outS: number; mediaId: string }>): Array<{ clip: number; at: "start" | "end"; word: string; s: number; e: number }> {
  const out: Array<{ clip: number; at: "start" | "end"; word: string; s: number; e: number }> = [];
  clips.forEach((c, i) => {
    const runsOn = (a: typeof c | undefined, b: typeof c | undefined) => !!a && !!b && a.mediaId === b.mediaId && Math.abs(a.outS - b.inS) < 0.001;
    const through = (t: number) => said(words.get(c.mediaId) ?? []).find(([, s, e]) => s < t - EDGE_S && e > t + EDGE_S);
    for (const [at, t, skip] of [["start", c.inS, runsOn(clips[i - 1], c)], ["end", c.outS, runsOn(c, clips[i + 1])]] as const) {
      const w = skip ? undefined : through(t);
      if (w) out.push({ clip: i + 1, at, word: w[0], s: w[1], e: w[2] });
    }
  });
  return out;
}
