import { describe, expect, it } from "vitest";
import { noteSource, ruleGroups, unsortedLine } from "../memory.js";

const rule = (id: string, scope: "all" | "gym" | "talking") => ({ id, text: id, scope, at: "", from: [] });

describe("What Claude remembers", () => {
  it("each tab shows its own rules and the ones for every video", () => {
    const rules = [rule("a", "all"), rule("g", "gym"), rule("t", "talking")];
    expect(ruleGroups(rules, "gym").map((g) => [g.label, g.rules.map((r) => r.id)])).toEqual([["Gym videos", ["g"]], ["Every video", ["a"]]]);
    expect(ruleGroups(rules, "talking").map((g) => g.label)).toEqual(["Talking videos", "Every video"]);
    expect(ruleGroups([rule("t", "talking")], "gym")).toEqual([]);
  });
  it("says where a note came from and that it isn't sorted yet", () => {
    expect(noteSource({ kind: "discard", about: "Bicep day" })).toBe("Discarded: Bicep day");
    expect(noteSource({ kind: "redo", about: null })).toBe("Redo");
    expect(noteSource({ kind: "told", about: null })).toBe("You told Claude");
    expect(unsortedLine(1)).toMatch(/^1 new note /);
    expect(unsortedLine(2)).toMatch(/^2 new notes /);
  });
});
