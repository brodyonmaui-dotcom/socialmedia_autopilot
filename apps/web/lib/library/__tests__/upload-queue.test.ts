import { MAX_UPLOAD_BYTES } from "@autopilot/core";
import { describe, expect, it } from "vitest";
import { scheduleNote } from "../approve-and-schedule.js";
import {
  backoffMs,
  barText,
  brokenOffText,
  classifyFiles,
  cleanTopic,
  DEFAULT_CHOICES,
  doneNote,
  folderLabel,
  formatBytes,
  isApplePhone,
  isHidden,
  overallProgress,
  parseSavedChoices,
  pickingText,
  rowStatusFromServer,
  serializeChoices,
  speedText,
  splitParts,
  startState,
  statusLabel,
  uploadClipHref,
  UploadRate,
} from "../upload-queue.js";

const MiB = 1024 * 1024;

describe("splitParts", () => {
  it("splits into 8 MiB parts, last holds the rest, 1-based, contiguous", () => {
    const parts = splitParts(20 * MiB, 8 * MiB);
    expect(parts).toEqual([
      { n: 1, start: 0, end: 8 * MiB },
      { n: 2, start: 8 * MiB, end: 16 * MiB },
      { n: 3, start: 16 * MiB, end: 20 * MiB },
    ]);
  });
  it("exact multiple, tiny file, empty file", () => {
    expect(splitParts(16 * MiB, 8 * MiB)).toHaveLength(2);
    expect(splitParts(5, 8 * MiB)).toEqual([{ n: 1, start: 0, end: 5 }]);
    expect(splitParts(0, 8 * MiB)).toEqual([]);
    expect(() => splitParts(10, 0)).toThrow();
  });
});

describe("waiting before a part is sent again", () => {
  it("doubles, capped", () => {
    expect([1, 2, 3, 4, 5, 9].map(backoffMs)).toEqual([1000, 2000, 4000, 8000, 8000, 8000]);
  });
});

describe("folders and ignore rules", () => {
  it("folder label is the parent directory name", () => {
    expect(folderLabel("Upper body/day 1/clip.mp4")).toBe("day 1");
    expect(folderLabel("Physique/clip.mp4")).toBe("Physique");
    expect(folderLabel("clip.mp4")).toBeNull();
    expect(folderLabel("")).toBeNull();
    expect(folderLabel(undefined)).toBeNull();
  });
  it("dotfiles anywhere in the path are hidden", () => {
    expect(isHidden({ name: ".DS_Store" })).toBe(true);
    expect(isHidden({ name: "._clip.mp4", relPath: "A/._clip.mp4" })).toBe(true);
    expect(isHidden({ name: "clip.mp4", relPath: "A/.hidden/clip.mp4" })).toBe(true);
    expect(isHidden({ name: "clip.mp4", relPath: "A/clip.mp4" })).toBe(false);
  });
  it("keeps mp4/mov/m4v (or video/*), ignores the rest and counts them", () => {
    const out = classifyFiles([
      { name: "a.mp4", size: 10, type: "video/mp4", relPath: "F/a.mp4" },
      { name: "b.MOV", size: 10, type: "" },
      { name: "c.m4v", size: 10, type: "video/x-m4v" },
      { name: "notes.txt", size: 10, type: "text/plain" },
      { name: ".DS_Store", size: 10, type: "" },
      { name: "._a.mp4", size: 10, type: "video/mp4" },
      { name: "empty.mp4", size: 0, type: "video/mp4" },
      { name: "huge.mp4", size: MAX_UPLOAD_BYTES + 1, type: "video/mp4" },
      { name: "podcast.mov", size: MAX_UPLOAD_BYTES, type: "video/quicktime" },
      { name: "thumb.jpg", size: 10, type: "image/jpeg" },
    ]);
    expect(out.accepted.map((f) => f.name)).toEqual(["a.mp4", "b.MOV", "c.m4v", "podcast.mov"]);
    expect(out.ignored).toBe(6);
    expect(out.overLimit).toBe(0);
  });
  it("respects the 200-file room", () => {
    const files = Array.from({ length: 5 }, (_, i) => ({ name: `v${i}.mp4`, size: 1, type: "video/mp4" }));
    const out = classifyFiles(files, 3);
    expect(out.accepted).toHaveLength(3);
    expect(out.overLimit).toBe(2);
  });
});

describe("labels", () => {
  it("uploads that broke off: what to do about them", () => {
    const f = (n: number) => `IMG_${n}.MOV`;
    expect(brokenOffText([])).toBe("");
    expect(brokenOffText([f(1)])).toBe("IMG_1.MOV didn't make it all the way. Choose it again to finish it.");
    expect(brokenOffText([1, 2, 3, 4, 5].map(f))).toBe("Not finished: IMG_1.MOV, IMG_2.MOV, IMG_3.MOV and 2 more. Choose them again to finish them.");
  });
  it("status labels", () => {
    expect(statusLabel({ status: "waiting", progress: 0 })).toBe("Waiting");
    expect(statusLabel({ status: "uploading", progress: 0.449 })).toBe("Uploading 45%");
    expect(statusLabel({ status: "processing", progress: 1 })).toBe("Uploaded, getting it ready");
    expect(statusLabel({ status: "already", progress: 0 })).toBe("Already in your library");
    expect(statusLabel({ status: "uploading", progress: 0.97 })).toBe("Uploading 97%");
    expect(statusLabel({ status: "uploading", progress: 1 })).toBe("Almost done");
    expect(statusLabel({ status: "shrinking", progress: 0.12 })).toBe("Making it smaller 12%");
    expect(statusLabel({ status: "shrinking", progress: 0.12, leftS: 200 })).toBe("Making it smaller 12% · about 3 min left");
    expect(statusLabel({ status: "duplicate", progress: 1 })).toBe("Already in your library");
    expect(statusLabel({ status: "failed", progress: 0.2 })).toBe("Didn't work");
  });
  it("server statuses map to rows", () => {
    expect(["done", "duplicate", "failed", "aborted", "uploaded", "processing"].map(rowStatusFromServer)).toEqual(["done", "duplicate", "failed", "cancelled", "processing", "processing"]);
  });
  it("sizes", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(5 * MiB)).toBe("5.0 MB");
    expect(formatBytes(200 * MiB)).toBe("200 MB");
    expect(formatBytes(3 * 1024 * MiB)).toBe("3.0 GB");
  });
});

describe("choices", () => {
  it("remembers type and role, survives junk", () => {
    expect(parseSavedChoices(serializeChoices({ videoType: "workout", role: "raw", topic: "x" }))).toEqual({ videoType: "workout", role: "raw", topic: "", exampleFor: null });
    expect(parseSavedChoices("nope")).toEqual(DEFAULT_CHOICES);
    expect(parseSavedChoices(null)).toEqual(DEFAULT_CHOICES);
    expect(parseSavedChoices('{"videoType":"cooking","role":"x"}')).toEqual(DEFAULT_CHOICES);
    expect(DEFAULT_CHOICES.role).toBe("raw"); // Claude edits it, unless he says it's finished
    expect(parseSavedChoices('{"videoType":"yap","role":"final"}')).toMatchObject({ videoType: "yap", role: "final" });
  });
  it("blocks the start until a type is chosen", () => {
    expect(startState(DEFAULT_CHOICES, 3)).toEqual({ canStart: false, hint: "Say what it is first" });
    expect(startState({ ...DEFAULT_CHOICES, videoType: "yap" }, 0)).toEqual({ canStart: false, hint: null });
    expect(startState({ ...DEFAULT_CHOICES, videoType: "yap" }, 2)).toEqual({ canStart: true, hint: null });
  });
  it("topic is one line, at most 120 chars", () => {
    expect(cleanTopic("a\nb")).toBe("a b");
    expect(cleanTopic("x".repeat(200))).toHaveLength(120);
  });
  it("done note names the type and a raw take", () => {
    expect(doneNote({ status: "done", progress: 1, videoType: "trading", role: "final" })).toBe("In your library as Trading");
    expect(doneNote({ status: "done", progress: 1, videoType: "yap", role: "raw" })).toBe("In your library as Yap · raw take");
    expect(doneNote({ status: "processing", progress: 1, videoType: "yap" })).toBeNull();
  });
  it("paused label keeps the percent", () => {
    expect(statusLabel({ status: "paused", progress: 0.456 })).toBe("Paused at 46%");
    expect(statusLabel({ status: "paused", progress: 0.456, needsFile: true })).toBe("Needs the video again");
  });
});

describe("overallProgress", () => {
  it("counts finished uploads and sent bytes of the round only", () => {
    const rows = [
      { status: "done" as const, size: 400 * MiB, progress: 1, queued: true },
      { status: "uploading" as const, size: 200 * MiB, progress: 0.5, queued: true },
      { status: "waiting" as const, size: 600 * MiB, progress: 0, queued: true },
      { status: "waiting" as const, size: 999 * MiB, progress: 0 },
    ];
    const o = overallProgress(rows)!;
    expect(o.text).toBe("1 of 3 · 500 MB of 1.2 GB");
    expect(o.done).toBe(1);
    expect(o.fraction).toBeCloseTo(500 / 1200, 5);
    expect(overallProgress([rows[3]!])).toBeNull();
  });
});

describe("scheduleNote", () => {
  it("reports scheduled and left-as-draft posts", () => {
    const stayed = [{ itemId: "x", platform: "tiktok" as const, reason: "needs a caption" }];
    expect(scheduleNote({ scheduled: 5, stayed, skipped: 0 })).toBe("Scheduled 5 posts · 1 left as a draft (needs a caption)");
    expect(scheduleNote({ scheduled: 1, stayed: [], skipped: 2 })).toBe("Scheduled 1 post · 2 skipped (already scheduled)");
    expect(scheduleNote({ scheduled: 0, stayed, skipped: 0 })).toContain("Nothing scheduled");
    expect(scheduleNote({ scheduled: 0, stayed: [], skipped: 0 }, false)).toMatch(/^Saved as drafts/);
  });
});

describe("style example uploads (F33)", () => {
  it("a style example needs no type; a normal upload still does", () => {
    expect(startState({ ...DEFAULT_CHOICES }, 1)).toEqual({ canStart: false, hint: "Say what it is first" });
    expect(startState({ ...DEFAULT_CHOICES, exampleFor: "day-breakdown" }, 1)).toEqual({ canStart: true, hint: null });
    expect(startState({ ...DEFAULT_CHOICES, exampleFor: "day-breakdown" }, 0).canStart).toBe(false);
  });
  it("is never remembered on the device, and the done note says it is never posted", () => {
    expect(serializeChoices({ ...DEFAULT_CHOICES, videoType: "workout", exampleFor: "talking" })).not.toContain("talking");
    expect(parseSavedChoices(serializeChoices({ ...DEFAULT_CHOICES, exampleFor: "talking" })).exampleFor).toBeNull();
    expect(doneNote({ status: "done", progress: 1, role: "final", exampleFor: "talking" })).toBe("In your library as a style example · never posted");
  });

  it("Show it: done, duplicate and already-in-library rows link to their clip in the All chip; nothing without a clip", () => {
    const id = "0b9f3c1e-7a2d-4c5b-9e8f-1a2b3c4d5e6f";
    expect(uploadClipHref({ status: "already", mediaId: id })).toBe(`/library?clip=${id}&status=all`);
    expect(uploadClipHref({ status: "duplicate", mediaId: id })).toBe(`/library?clip=${id}&status=all`);
    expect(uploadClipHref({ status: "done", mediaId: id })).toBe(`/library?clip=${id}&status=all`);
    expect(uploadClipHref({ status: "already" })).toBeNull(); // an old upload row without a clip id
    expect(uploadClipHref({ status: "processing", mediaId: id })).toBeNull();
    expect(uploadClipHref({ status: "failed", mediaId: id })).toBeNull();
    expect(uploadClipHref({ status: "done", mediaId: "../settings" })).toBeNull();
  });
});

describe("speed and time left", () => {
  it("measures the last seconds, across files, and never counts what storage already held", () => {
    const r = new UploadRate();
    r.add("a", 50_000_000, 0);
    expect(r.bps(1000)).toBeNull();
    r.add("a", 60_000_000, 5000);
    r.add("b", 0, 5000);
    r.add("b", 10_000_000, 10_000);
    expect(r.bps(10_000)).toBe(2_000_000);
    expect(r.bps(60_000)).toBeNull();
  });
  it("a file that starts over isn't negative speed", () => {
    const r = new UploadRate();
    r.add("a", 0, 0);
    r.add("a", 8_000_000, 4000);
    r.add("a", 0, 5000);
    expect(r.bps(5000)).toBe(1_600_000);
  });
  it("says it in words", () => {
    expect(speedText(2_400_000, 432_000_000)).toBe("2.4 MB/s · about 3 min left");
    expect(speedText(2_400_000, 10_000_000)).toBe("2.4 MB/s · less than a minute left");
    expect(speedText(300_000, 5_000_000_000)).toBe("0.30 MB/s · about 4.6 h left");
    expect(speedText(null, 10)).toBe("");
  });
});

describe("the phone's own picker", () => {
  it("knows an iPhone and an iPad that says it's a Mac", () => {
    expect(isApplePhone({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X)" })).toBe(true);
    expect(isApplePhone({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", maxTouchPoints: 5 })).toBe(true);
    expect(isApplePhone({ userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", maxTouchPoints: 0 })).toBe(false);
    expect(isApplePhone({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" })).toBe(false);
  });
  it("counts along", () => {
    expect(pickingText("photos", 3)).toContain("After you tap Add");
    expect(pickingText("photos", 83)).toContain("(1:23)");
    expect(pickingText("files", 83)).not.toContain("convert");
  });
});

describe("the bar on every other page", () => {
  const row = (status: "waiting" | "shrinking" | "uploading" | "paused" | "processing" | "done", more: object = {}) => ({ status, size: 100, progress: 0.5, queued: true, ...more });
  const say = (rows: ReturnType<typeof row>[], more: Partial<{ paused: boolean; waitingFor: "connection" | "sign-in" }> = {}) => barText({ rows, paused: false, waitingFor: null, ...more });
  it("says how far it is, or what it waits for", () => {
    expect(say([row("uploading"), row("waiting")])).toBe("Uploading 2 videos · 25%");
    expect(say([row("processing"), row("uploading")])).toBe("Uploading 1 video · 75%");
    expect(say([row("shrinking")])).toBe("Getting 1 video ready to upload");
    expect(say([row("paused")], { waitingFor: "connection" })).toBe("Upload is waiting for the connection");
    expect(say([row("paused")], { waitingFor: "sign-in" })).toBe("Sign in again to finish your upload");
    expect(say([row("paused")], { paused: true })).toBe("Upload paused");
    expect(say([row("paused", { needsFile: true })])).toBe("An upload needs its video again");
  });
  it("nothing to say: nothing on its way", () => {
    expect(say([])).toBeNull();
    expect(say([row("processing"), row("done")])).toBeNull();
    expect(say([row("waiting", { queued: false })])).toBeNull();
  });
});
