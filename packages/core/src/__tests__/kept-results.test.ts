// captionSimilarity and localDate keep what they worked out. A kept answer must be the same as a fresh one.
import { expect, it } from "vitest";
import { captionSimilarity, captionWords } from "../caption-compose.js";
import { localDate, localParts } from "../time.js";

let seed = 7;
const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
const WORDS = "gym push pull it's day loss wait risk é ü 10K 🥀 #gym #ict - … Trade RECAP".split(" ");
const caption = () => Array.from({ length: rnd(14) }, () => WORDS[rnd(WORDS.length)]).join(rnd(5) ? " " : "\n");

function fresh(a: string, b: string): number {
  const grams = (t: string) => {
    const w = captionWords(t);
    return new Set(w.length < 3 ? w : w.slice(2).map((_, i) => `${w[i]} ${w[i + 1]} ${w[i + 2]}`));
  };
  const [A, B] = [grams(a), grams(b)];
  const both = [...A].filter((g) => B.has(g)).length;
  return A.size && B.size ? both / (A.size + B.size - both) : 0;
}

it("captions: a kept answer is the same as a fresh one, also after old ones are dropped", () => {
  for (let i = 0; i < 6000; i++) {
    const a = caption();
    const b = rnd(6) ? caption() : `${a} ${caption()}`;
    expect(captionSimilarity(a, b)).toBe(fresh(a, b));
    expect(captionSimilarity(a, b)).toBe(fresh(a, b));
  }
});

it("dates: same local day as a fresh one, clock changes and odd zones included", () => {
  for (const zone of ["UTC", "America/New_York", "Asia/Kathmandu", "Australia/Lord_Howe"])
    for (let i = 0; i < 6000; i++) {
      const at = new Date(Date.UTC(2026, 0, 1) + rnd(400 * 86_400) * 1000 + rnd(1000));
      const p = localParts(at, zone);
      expect(localDate(at, zone)).toBe(`${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`);
    }
});
