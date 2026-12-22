import { describe, expect, it } from "vitest";
import { ALERT_KINDS, PUSH_KINDS_DEFAULT, isAlertKind } from "../types.js";

describe("alert kinds (F14 weekly loop)", () => {
  it("declares batch-ready and report-ready", () => {
    expect(ALERT_KINDS).toContain("batch-ready");
    expect(ALERT_KINDS).toContain("report-ready");
    expect(isAlertKind("batch-ready")).toBe(true);
    expect(isAlertKind("report-ready")).toBe(true);
    expect(new Set(ALERT_KINDS).size).toBe(ALERT_KINDS.length);
  });

  it("batch-ready is pushed by default, report-ready is page-only", () => {
    expect(PUSH_KINDS_DEFAULT).toContain("batch-ready");
    expect(PUSH_KINDS_DEFAULT).not.toContain("report-ready");
    // 2026-12-22: a missed post and a finished edit buzz the phone
    expect(isAlertKind("missed-slot")).toBe(true);
    expect(PUSH_KINDS_DEFAULT).toEqual(expect.arrayContaining(["missed-slot", "edit-ready"]));
    // F30: drafts-rolled is page-only (the hourly auto-roll of past drafts)
    expect(isAlertKind("drafts-rolled")).toBe(true);
    expect(PUSH_KINDS_DEFAULT).not.toContain("drafts-rolled");
    for (const k of PUSH_KINDS_DEFAULT) expect(isAlertKind(k)).toBe(true);
  });
});
