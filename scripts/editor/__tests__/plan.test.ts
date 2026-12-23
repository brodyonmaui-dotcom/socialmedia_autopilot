import { describe, expect, it } from "vitest";
import { planFile } from "../cli.js";

describe("an edit as a plan file again", () => {
  const edl = { clips: [{ mediaId: "a", inS: 1, outS: 9, speed: 1 }] };
  const words = { template: "gym-edit", videoType: "workout", caption: "to failure", title: "To failure" };

  it("keeps his words, the light and the crop, and says what it answers", () => {
    const bench = { gamma: { a: 0.8 }, focus: 0.4, gymShare: 0.35 };
    expect(planFile({ ...words, redoId: "r", fixOf: null, bench, edl })).toEqual({ redoId: "r", ...words, note: "", ...bench, edl });
    expect(planFile({ ...words, redoId: null, fixOf: "f", bench: null, edl })).toEqual({ fixOf: "f", ...words, note: "", edl });
    expect(planFile({ ...words, redoId: null, fixOf: null, bench: null, edl })).toEqual({ ...words, note: "", edl });
  });

  it("knows the captions belong to these cuts, so they don't have to be made again", () => {
    expect(planFile({ ...words, redoId: "r", fixOf: null, bench: null, edl: { ...edl, captions: { words: [["hi", 0, 1]] } } }).captionsFor).toBe("1-9");
  });
});
