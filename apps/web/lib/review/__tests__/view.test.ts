import { describe, expect, it } from "vitest";
import { fmtLength, hasBusy, jobChip, jobsSummary, judgeChip, parseApproveInput, pollShouldRefresh, toggleIn, typeName, videoFileName } from "../view.js";
import { dayLabelOf, editsButtonLabel } from "../make.js";

const fd = (o: Record<string, string[]>) => ({ get: (k: string) => o[k]?.[0] ?? null, getAll: (k: string) => o[k] ?? [] });

describe("labels", () => {
  it("fmtLength and typeName", () => {
    expect(fmtLength(24.4)).toBe("0:24");
    expect(fmtLength(61)).toBe("1:01");
    expect(fmtLength(null)).toBe("");
    expect(typeName("workout")).toBe("Workout");
    expect(typeName(null)).toBe("Video");
  });
  it("a saved video is named after its title", () => {
    expect(videoFileName("Rows until the lights went out")).toBe("rows-until-the-lights-went-out.mp4");
    expect(videoFileName("  Leg day… mostly regret!  ")).toBe("leg-day-mostly-regret.mp4");
    expect(videoFileName("")).toBe("video.mp4");
    expect(videoFileName("a".repeat(90))).toBe(`${"a".repeat(60)}.mp4`);
  });
  it("make-edits labels", () => {
    expect(editsButtonLabel(0)).toBe("Make edits");
    expect(editsButtonLabel(1)).toBe("Make 1 edit");
    expect(editsButtonLabel(3)).toBe("Make 3 edits");
    expect(dayLabelOf("2026-11-30")).toBe("Mon 30 Nov");
    expect(dayLabelOf("soon")).toBe("soon");
  });
});

describe("edit jobs", () => {
  it("chips by status", () => {
    expect(jobChip({ status: "queued", replaces: null })).toEqual({ label: "Waiting its turn", tone: "neutral", busy: true });
    expect(jobChip({ status: "running", replaces: "x" })).toMatchObject({ label: "Making it now (redo)", busy: true });
    expect(jobChip({ status: "failed", replaces: null })).toMatchObject({ tone: "danger", busy: false });
  });
  it("summary and busy", () => {
    expect(jobsSummary([{ status: "done" }])).toBeNull();
    expect(jobsSummary([{ status: "running" }])).toBe("Making 1 edit");
    expect(jobsSummary([{ status: "running" }, { status: "queued" }])).toBe("Making 2 edits (1 waiting)");
    expect(jobsSummary([{ status: "queued" }])).toBe("1 edit is waiting for the worker");
    expect(hasBusy([{ status: "failed" }])).toBe(false);
    expect(hasBusy([{ status: "queued" }])).toBe(true);
  });
  it("refreshes only when something we were waiting on finished", () => {
    const prev = new Set(["a", "b"]);
    expect(pollShouldRefresh(prev, [{ id: "a", status: "running" }])).toBe(false);
    expect(pollShouldRefresh(prev, [{ id: "a", status: "done" }])).toBe(true);
    expect(pollShouldRefresh(prev, [{ id: "z", status: "done" }])).toBe(false);
  });
});

describe("judge chip", () => {
  it("empty caption needs one", () => expect(judgeChip("  ", [])).toEqual({ label: "Needs a caption", tone: "warn" }));
  it("errors first, then warnings, else fine", () => {
    expect(judgeChip("x", [{ severity: "warn", message: "w" }, { severity: "error", message: "names an identifiable place" }])).toEqual({ label: "Fix before posting: names an identifiable place", tone: "warn" });
    expect(judgeChip("x", [{ severity: "warn", message: "w1" }])).toEqual({ label: "w1", tone: "warn" });
    expect(judgeChip("x", [{ severity: "warn", message: "w1" }, { severity: "warn", message: "w2" }]).label).toBe("2 notes on the caption");
    expect(judgeChip("x", [])).toEqual({ label: "Caption looks fine", tone: "ok" });
  });
});

describe("platform + form parsing", () => {
  it("toggleIn keeps the fixed order", () => {
    expect(toggleIn(["instagram", "youtube"], "tiktok", true)).toEqual(["instagram", "tiktok", "youtube"]);
    expect(toggleIn(["instagram", "youtube"], "instagram", false)).toEqual(["youtube"]);
  });
  it("parseApproveInput drops unknown platforms and caps lengths", () => {
    const r = parseApproveInput(fd({ mediaId: ["m"], platform: ["instagram", "snapchat", "instagram", "tiktok"], caption: ["x".repeat(3000)], title: ["t".repeat(200)] }));
    expect(r.platforms).toEqual(["instagram", "tiktok"]);
    expect(r.caption).toHaveLength(2200);
    expect(r.title).toHaveLength(100);
  });
});
