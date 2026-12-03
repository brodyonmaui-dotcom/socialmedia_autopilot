import { describe, expect, it } from "vitest";
import { EDL_GRADE_FILTERS, EDL_LIMITS, edlArgs, gradeFilters, parseEdl, type Edl } from "../edl.js";

/** F33 EDL v1 additions: `grade` (mild moody curve, before the texts) and the text limit raised to 60. */
const id = "00000000-0000-4000-8000-000000000001";
const base: Edl = { v: 1, fit: "fill", clips: [{ mediaId: id, inS: 0, outS: 10, speed: 1 }], texts: [], sound: null, originalVolume: 1, coverS: null };
const inputs = { clipPaths: ["/c.mp4"], fontPath: "/f.ttf", outPath: "/o.mp4", clipHasAudio: [true] };
const graph = (e: Edl) => {
  const a = edlArgs(e, inputs, { measured: null });
  return a[a.indexOf("-filter_complex") + 1]!;
};

describe("EDL grade (F33)", () => {
  it("parses: missing = none (old EDLs read back unchanged), moody kept, none dropped, anything else refused", () => {
    const old = parseEdl(base);
    expect(old.ok && old.edl).toEqual(base);
    expect(old.ok && "grade" in old.edl).toBe(false);
    const moody = parseEdl({ ...base, grade: "moody" });
    expect(moody.ok && moody.edl.grade).toBe("moody");
    const none = parseEdl({ ...base, grade: "none" });
    expect(none.ok && "grade" in none.edl).toBe(false);
    expect(parseEdl({ ...base, grade: "teal-orange" })).toEqual({ ok: false, error: "Pick a colour look from the list." });
  });

  it("filter args: a mild eq + curves on the picture, after the concat and before the texts; none = no filter", () => {
    expect(gradeFilters("moody")).toEqual([EDL_GRADE_FILTERS.moody]);
    expect(gradeFilters("none")).toEqual([]);
    expect(gradeFilters(undefined)).toEqual([]);
    expect(EDL_GRADE_FILTERS.moody).toMatch(/^eq=contrast=1\.\d+:brightness=-0\.\d+:saturation=0\.\d+,curves=m='[\d./ ]+'$/);
    const withText: Edl = { ...base, grade: "moody", texts: [{ text: "Push Day", startS: 0, endS: 3, position: "center", style: "bold" }] };
    const g = graph(withText);
    const cat = g.indexOf("[v_cat]");
    const grade = g.indexOf("eq=contrast=");
    const text = g.indexOf("drawtext=");
    expect(cat).toBeGreaterThan(-1);
    expect(grade).toBeGreaterThan(cat);
    expect(text).toBeGreaterThan(grade);
    expect(graph(base)).not.toContain("eq=contrast=");
    expect(graph(base)).toContain("[v_cat]null[v_out]");
    expect(graph({ ...base, grade: "moody" })).toContain(`[v_cat]${EDL_GRADE_FILTERS.moody}[v_out]`);
  });

  it("texts: up to 60 per edit (a split breakdown's tally), 61 refused", () => {
    expect(EDL_LIMITS.maxTexts).toBe(60);
    const texts = (n: number) => Array.from({ length: n }, (_, i) => ({ text: `${i} – CHEST`, startS: (i % 9) + 0.1, endS: (i % 9) + 1, position: "bottom" as const, style: "bold" as const }));
    expect(parseEdl({ ...base, texts: texts(60) }).ok).toBe(true);
    expect(parseEdl({ ...base, texts: texts(61) })).toEqual({ ok: false, error: "Use at most 60 text overlays." });
  });
});
