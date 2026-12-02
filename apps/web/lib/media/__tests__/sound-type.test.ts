import { describe, expect, it } from "vitest";
import { soundContentType } from "../sound-type.js";

describe("soundContentType", () => {
  it("maps audio extensions so Safari plays the Studio sound", () => {
    expect(soundContentType("sounds/abc.MP3")).toBe("audio/mpeg");
    expect(soundContentType("sounds/abc.m4a")).toBe("audio/mp4");
    expect(soundContentType("sounds/abc.wav")).toBe("audio/wav");
  });
  it("keeps the default for video or unknown keys", () => {
    expect(soundContentType("sounds/abc.mp4")).toBeNull();
    expect(soundContentType("")).toBeNull();
  });
});
