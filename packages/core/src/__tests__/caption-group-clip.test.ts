import { describe, expect, it } from "vitest";
import { captionGroupForClip } from "../caption-templates.js";

describe("captionGroupForClip (creator-set type, never the legacy pillar)", () => {
  it("maps the creator's video type", () => {
    expect(captionGroupForClip("workout")).toBe("gym");
    expect(captionGroupForClip("physique")).toBe("gym");
    expect(captionGroupForClip("yap")).toBe("lifestyle");
  });
  it("gives no template group for trading or an unset type (a trading recap labelled 'gym' never gets a gym caption)", () => {
    expect(captionGroupForClip("trading")).toBeNull();
    expect(captionGroupForClip(null)).toBeNull();
    expect(captionGroupForClip(undefined)).toBeNull();
    expect(captionGroupForClip("gym")).toBeNull(); // a pillar value passed by mistake is not a type
  });
});
