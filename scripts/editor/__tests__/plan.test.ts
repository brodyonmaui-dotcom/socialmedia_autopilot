import { describe, expect, it } from "vitest";
import type { Edl } from "../../../packages/media/src/index.js";
import { madeOf, planFile, type Plan } from "../cli.js";

describe("an edit as a plan file again", () => {
  const edl = { clips: [{ mediaId: "a", inS: 1, outS: 9, speed: 1 }] };
  const words = { template: "gym-edit", videoType: "workout", caption: "to failure", title: "To failure" };

  it("keeps his words, the light and the crop, and says what it answers", () => {
    const bench = { gamma: { a: 0.8 }, light: "darker" as const, focus: 0.4, gymShare: 0.35 };
    expect(planFile({ ...words, redoId: "r", fixOf: null, bench, edl })).toEqual({ redoId: "r", ...words, note: "", ...bench, edl });
    expect(planFile({ ...words, redoId: null, fixOf: "f", bench: null, edl })).toEqual({ fixOf: "f", ...words, note: "", edl });
    expect(planFile({ ...words, redoId: null, fixOf: null, bench: null, edl })).toEqual({ ...words, note: "", edl });
  });

  it("new words don't need a new render; a new cut, light or mix does", () => {
    const edl = { clips: [{ mediaId: "a", inS: 0, outS: 8, speed: 1 }], originalVolume: 0.3 } as unknown as Edl;
    const plan = { template: "gym-edit", videoType: "workout", caption: "one", title: "one", gymShare: 0.35, edl };
    const made = madeOf(plan, edl);
    expect(madeOf({ ...plan, caption: "two", title: "two", note: "two" } as Plan, edl)).toBe(made);
    expect(madeOf({ ...plan, gymShare: 0.3 }, edl)).not.toBe(made);
    expect(madeOf({ ...plan, gamma: { a: 0.8 } }, edl)).not.toBe(made);
    expect(madeOf({ ...plan, hide: { a: { zoom: [0, 0, 0.9] } } }, edl)).not.toBe(made);
    expect(madeOf({ ...plan, light: "darker" }, edl)).not.toBe(made);
    expect(madeOf(plan, { ...edl, originalVolume: 0.4 })).not.toBe(made);
  });
  it("knows the captions belong to these cuts, so they don't have to be made again", () => {
    expect(planFile({ ...words, redoId: "r", fixOf: null, bench: null, edl: { ...edl, captions: { words: [["hi", 0, 1]] } } }).captionsFor).toBe("1-9");
  });
});
