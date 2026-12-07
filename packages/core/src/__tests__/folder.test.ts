import { describe, expect, it } from "vitest";
import { checkFolderLabel, plausibleCapturedAt, weekFolderLabel } from "../folder.js";

describe("checkFolderLabel", () => {
  it("trims and collapses spaces", () => {
    expect(checkFolderLabel("  Upper   body ")).toEqual({ ok: true, folder: "Upper body" });
  });
  it("refuses empty, too long, slashes and control characters", () => {
    expect(checkFolderLabel("   ").ok).toBe(false);
    expect(checkFolderLabel("x".repeat(61)).ok).toBe(false);
    expect(checkFolderLabel("x".repeat(60)).ok).toBe(true);
    expect(checkFolderLabel("a/b").ok).toBe(false);
    expect(checkFolderLabel("C:\\clips").ok).toBe(false);
    expect(checkFolderLabel("a\u0001b").ok).toBe(false);
    expect(checkFolderLabel(5).ok).toBe(false);
  });
});

describe("weekFolderLabel", () => {
  it("is the Monday of the week", () => {
    expect(weekFolderLabel(new Date("2026-11-26T12:00:00Z"), "UTC")).toBe("Week of Nov 23");
    expect(weekFolderLabel(new Date("2026-11-23T00:30:00Z"), "UTC")).toBe("Week of Nov 23");
    expect(weekFolderLabel(new Date("2026-11-29T23:00:00Z"), "UTC")).toBe("Week of Nov 23");
  });
  it("uses the given zone for the day", () => {
    // Sun 29 Nov 23:00Z is already Mon 30 Nov in Auckland (UTC+13).
    expect(weekFolderLabel(new Date("2026-11-29T23:00:00Z"), "Pacific/Auckland")).toBe("Week of Nov 30");
  });
});

describe("plausibleCapturedAt", () => {
  const now = new Date("2026-12-04T12:00:00Z");
  it("keeps a real recording time; refuses format zeros, junk and (at ingest) a clock in the future", () => {
    expect(plausibleCapturedAt("2026-11-09T18:00:00.000000Z", { now })).toBe("2026-11-09T18:00:00.000Z");
    expect(plausibleCapturedAt(new Date("2019-06-01T00:00:00Z"))).toBe("2019-06-01T00:00:00.000Z");
    expect(plausibleCapturedAt("1904-01-01T00:00:00.000000Z")).toBeNull(); // QuickTime's zero
    expect(plausibleCapturedAt("1970-01-01T00:00:00Z")).toBeNull(); // Unix's zero
    expect(plausibleCapturedAt("not a date")).toBeNull();
    expect(plausibleCapturedAt(null)).toBeNull();
    expect(plausibleCapturedAt("")).toBeNull();
    expect(plausibleCapturedAt("2026-12-10T00:00:00Z", { now })).toBeNull(); // a wrong camera clock, at ingest
    expect(plausibleCapturedAt("2026-12-05T06:00:00Z", { now })).toBe("2026-12-05T06:00:00.000Z"); // time zones: a day of slack
    expect(plausibleCapturedAt("2031-02-03T08:00:00Z")).toBe("2031-02-03T08:00:00.000Z"); // reading stored rows: no future bound
  });
});
