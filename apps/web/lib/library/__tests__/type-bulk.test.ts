import { describe, expect, it } from "vitest";
import { AUTO_EDIT_TYPE_HINT, TYPE_MENU, typeDoneText } from "../type-bulk.js";

describe("type menu words", () => {
  it("is Workout · Physique · Yap · Trading · Clear, in that order", () => {
    expect(TYPE_MENU.map((t) => t.label)).toEqual(["Workout", "Physique", "Yap", "Trading", "Clear type"]);
    expect(TYPE_MENU.map((t) => t.value)).toEqual(["workout", "physique", "yap", "trading", ""]);
  });
  it("result lines", () => {
    expect(typeDoneText(12, "workout")).toBe("Set Workout on 12 clips");
    expect(typeDoneText(1, "yap")).toBe("Set Yap on 1 clip");
    expect(typeDoneText(3, "")).toBe("Cleared the type on 3 clips");
    expect(typeDoneText(0, "workout")).toMatch(/already have that type/);
  });
  it("the hint says where to set types", () => {
    expect(AUTO_EDIT_TYPE_HINT).toBe("Auto-edit uses unsorted clips you've typed Workout or Physique — set types in Sort your library");
  });
});
