import { describe, expect, it } from "vitest";
import type { LibraryClip } from "../data.js";
import {
  clipChipLabels,
  sectionOrderFor,
  SORT_LABEL,
  calendarLockNote,
  calendarLockReason,
  cardTags,
  clipBadges,
  EMPTY_BY_STATUS,
  lifecycleLabel,
  statusChips,
  clipAriaLabel,
  clipUseLines,
  durationText,
  libraryUrl,
  noteParams,
  groupClips,
  parseLibraryParams,
  pillarOptions,
  resultNote,
  safeBack,
  scheduledLong,
  scheduledShort,
  tagOptions,
  withNote,
} from "../screen.js";

const ID = "11111111-2222-4333-8444-555555555555";
const ID2 = "aaaaaaaa-2222-4333-8444-555555555555";

const clip = (o: Partial<LibraryClip> = {}): LibraryClip => ({
  mediaId: ID,
  label: "demo-0001",
  durationS: 42,
  pillar: "gym",
  status: "ready",
  tags: [],
  flagged: 0,
  hasPoster: true,
  usedIn: 0,
  lifecycle: "ready",
  role: "final",
  videoType: null,
  derivedFrom: null,
  folder: null,
  marks: {},
  at: "2026-11-25T12:00:00.000Z",
  addedAt: "2026-11-25T12:00:00.000Z",
  focused: false,
  href: "/library",
  ...o,
});

describe("library URL state", () => {
  it("parses and sanitises the query", () => {
    expect(parseLibraryParams({ q: "  leg day  ", pillar: "gym", tag: "no-sound", cursor: "abc_-1", focus: ID, clip: ID2 })).toEqual({
      q: "leg day",
      pillar: "gym",
      tag: "no-sound",
      cursor: "abc_-1",
      focus: ID,
      clip: ID2,
      group: "week",
      status: "ready",
      sort: "newest",
      select: false,
      noType: false,
    });
    expect(parseLibraryParams({ q: ["a", "b"], pillar: "<x>", tag: "nope", cursor: "a/b", focus: "x", clip: "1" })).toEqual({
      q: "a",
      pillar: null,
      tag: null,
      cursor: null,
      focus: null,
      clip: null,
      group: "week",
      status: "ready",
      sort: "newest",
      select: false,
      noType: false,
    });
    expect(parseLibraryParams({ status: "posted", sort: "longest", select: "1" })).toMatchObject({ status: "posted", sort: "longest", select: true });
    expect(parseLibraryParams({ status: "x", sort: "y", select: "0" })).toMatchObject({ status: "ready", sort: "newest", select: false });
    expect(parseLibraryParams({ type: "none" }).noType).toBe(true);
    expect(parseLibraryParams({ type: "workout" }).noType).toBe(false);
    expect(libraryUrl({ noType: true, select: true })).toBe("/library?type=none&select=1");
    expect(parseLibraryParams({}).q).toBe("");
  });

  it("builds stable URLs without empty keys", () => {
    expect(libraryUrl({})).toBe("/library");
    expect(libraryUrl({ q: "a b", tag: "flagged", clip: ID })).toBe(`/library?q=a+b&tag=flagged&clip=${ID}`);
  });

  it("filter options drop the cursor, focus and dialog and mark the current one", () => {
    const p = parseLibraryParams({ q: "x", pillar: "gym", cursor: "c1", clip: ID, focus: ID });
    const pills = pillarOptions(["gym", "meal"], p);
    expect(pills.map((o) => o.label)).toEqual(["All topics", "Gym", "Meal"]);
    expect(pills.find((o) => o.current)!.label).toBe("Gym");
    expect(pills[2]!.href).toBe("/library?q=x&pillar=meal");
    const tags = tagOptions(p);
    expect(tags[0]).toEqual({ label: "Any tag", href: "/library?q=x&pillar=gym", current: true });
    expect(tags[1]!.label).toBe("Needs a touch-up");
    expect(tags.find((t) => t.label === "No sound yet")!.href).toBe("/library?q=x&pillar=gym&tag=no-sound");
  });

  it("keeps an unknown current pillar in the list so the Dropdown shows it", () => {
    expect(pillarOptions([], parseLibraryParams({ pillar: "travel" })).map((o) => o.label)).toEqual(["All topics", "Travel"]);
  });
});

describe("clip facts", () => {
  it("formats durations", () => {
    expect(durationText(42.4)).toBe("0:42");
    expect(durationText(61)).toBe("1:01");
    expect(durationText(null)).toBeNull();
  });

  it("schedule lines", () => {
    expect(scheduledShort(0)).toBeNull();
    expect(scheduledShort(2)).toBe("Scheduled 2×");
    expect(scheduledLong(1)).toBe("Scheduled in 1 post");
    expect(scheduledLong(0)).toBe("Not scheduled yet");
  });

  it("card tags: flagged first, at most two", () => {
    const tags = [
      { code: "no-sound", label: "No sound yet" },
      { code: "landscape", label: "Landscape" },
    ];
    expect(cardTags(clip({ tags })).map((t) => t.label)).toEqual(["No sound yet", "Landscape"]);
    expect(cardTags(clip({ tags, flagged: 1 })).map((t) => t.label)).toEqual(["Needs a touch-up", "No sound yet"]);
    expect(clipAriaLabel(clip({ tags, usedIn: 2 }))).toBe("demo-0001, Ready, 0:42, Scheduled 2 times, No sound yet, Landscape");
  });
});

describe("lifecycle chips, badges and the calendar lock", () => {
  const counts = { unsorted: 5, ready: 4, scheduled: 3, posted: 2, archived: 1, raw: 6, examples: 2, all: 21 };
  it("chips: Unsorted · Ready · Scheduled · Posted · Archived · Raw takes · Examples · All, with counts and urls", () => {
    const chips = statusChips(parseLibraryParams({ status: "posted", q: "leg" }), counts);
    expect(chips.map((c) => [c.label, c.count])).toEqual([["Unsorted", 5], ["Ready", 4], ["Scheduled", 3], ["Posted", 2], ["Archived", 1], ["Raw takes", 6], ["Examples", 2], ["All", 21]]);
    expect(chips.filter((c) => c.current).map((c) => c.label)).toEqual(["Posted"]);
    expect(chips.find((c) => c.status === "ready")!.href).toBe("/library?q=leg");
    expect(chips.find((c) => c.status === "raw")!.href).toBe("/library?q=leg&status=raw");
    expect(Object.keys(EMPTY_BY_STATUS).sort()).toEqual(chips.map((c) => c.status).sort());
  });
  it("parses the new statuses and falls back to Ready", () => {
    expect(parseLibraryParams({ status: "unsorted" }).status).toBe("unsorted");
    expect(parseLibraryParams({ status: "raw" }).status).toBe("raw");
    expect(parseLibraryParams({ status: "calendar" }).status).toBe("ready");
  });
  it("badges: the lifecycle word (Ready in the accent) then the type; a raw take says Raw take", () => {
    expect(clipBadges(clip({ lifecycle: "ready", videoType: "workout" }))).toEqual([
      { code: "lifecycle", label: "Ready", tone: "accent" },
      { code: "type", label: "Workout", tone: "neutral" },
    ]);
    expect(clipBadges(clip({ lifecycle: "posted" }))).toEqual([{ code: "lifecycle", label: "Posted", tone: "neutral" }]);
    expect(lifecycleLabel(clip({ role: "raw", lifecycle: "new" }))).toBe("Raw take");
    expect(lifecycleLabel(clip({ lifecycle: "new" }))).toBe("Unsorted");
  });
  it("Add to calendar is off for posted, archived, used and raw clips, with the reason", () => {
    expect(calendarLockReason(clip({ lifecycle: "ready" }))).toBeNull();
    expect(calendarLockReason(clip({ lifecycle: "new" }))).toBeNull();
    expect(calendarLockReason(clip({ lifecycle: "scheduled" }))).toBeNull();
    expect(calendarLockReason(clip({ lifecycle: "posted" }))).toBe("Already posted");
    expect(calendarLockReason(clip({ lifecycle: "archived" }))).toBe("Archived");
    expect(calendarLockReason(clip({ role: "raw", lifecycle: "new" }))).toBe("A raw take: edit it first");
  });
  it("the select bar note counts what will be skipped", () => {
    expect(calendarLockNote(3, 0)).toBeNull();
    expect(calendarLockNote(3, 1)).toBe("1 of 3 are posted, archived or raw takes and will be skipped.");
    expect(calendarLockNote(1, 1)).toMatch(/can't go on the calendar/);
  });
});

describe("result notes", () => {
  it("round-trips through the URL and replaces an older note", () => {
    const url = withNote("/library?done=error&reason=x", noteParams({ kind: "moved" }));
    expect(url).toBe("/library?done=moved");
    const sp = Object.fromEntries(new URL(url, "http://x").searchParams);
    expect(resultNote(sp)).toEqual({ tone: "info", text: "Moved. The clip's folder is updated." });
    expect(withNote(`/library?clip=${ID}`, noteParams({ kind: "moved" }))).toBe(`/library?clip=${ID}&done=moved`);
  });

  it("error and unknown notes", () => {
    expect(resultNote({ done: "error", reason: "no clips selected" })).toEqual({ tone: "danger", text: "That didn't work: no clips selected. Nothing was changed." });
    expect(resultNote({ done: "error", reason: "<script>" })!.text).toBe("That didn't work: something went wrong. Nothing was changed.");
    expect(resultNote({ done: "nope" })).toBeNull();
    expect(resultNote({})).toBeNull();
  });

  it("safeBack only allows library paths", () => {
    expect(safeBack("/library?q=a")).toBe("/library?q=a");
    expect(safeBack("/libraryx")).toBe("/library");
    expect(safeBack("//evil.example/library")).toBe("/library");
    expect(safeBack("https://evil.example")).toBe("/library");
    expect(safeBack(undefined, "/library/upload")).toBe("/library/upload");
  });
});

describe("clip dialog: where it's used", () => {
  // 2099-11-24 is a Tuesday. Zones are passed in (the calendar's creator zone); none is hard-coded in the app.
  const uses = [
    { platform: "instagram", scheduledFor: new Date("2099-11-24T18:00:00Z"), status: "approved" },
    { platform: "tiktok", scheduledFor: null, status: "draft" },
    { platform: "youtube", scheduledFor: new Date("2099-11-02T09:05:00Z"), status: "published" },
    { platform: "snapchat", scheduledFor: new Date("2099-11-03T09:05:00Z"), status: "queued" },
  ];

  it("platform · creator-local day and time, untimed says so, status words only from the status", () => {
    const lines = clipUseLines(uses, "UTC");
    expect(lines.map((l) => l.text)).toEqual([
      "Instagram · Tue 24 Nov, 6:00 PM",
      "TikTok · not timed yet · needs approval",
      "YouTube · Mon 2 Nov, 9:05 AM · posted",
      "Snapchat · Tue 3 Nov, 9:05 AM",
    ]);
    expect(new Set(lines.map((l) => l.key)).size).toBe(4);
  });

  it("links to the calendar week that holds the post (Monday of the local day)", () => {
    const lines = clipUseLines(uses, "UTC");
    expect(lines.map((l) => l.href)).toEqual(["/calendar?view=week&d=2099-11-23", "/calendar", "/calendar?view=week&d=2099-11-02", "/calendar?view=week&d=2099-11-02"]);
  });

  it("uses the zone it is given (day can shift across midnight)", () => {
    const late = [{ platform: "instagram", scheduledFor: new Date("2099-11-23T23:30:00Z"), status: "approved" }];
    expect(clipUseLines(late, "UTC")[0]!.text).toBe("Instagram · Mon 23 Nov, 11:30 PM");
    const east = clipUseLines(late, "Etc/GMT-2")[0]!;
    expect(east.text).toBe("Instagram · Tue 24 Nov, 1:30 AM");
    expect(east.href).toBe("/calendar?view=week&d=2099-11-23");
    expect(clipUseLines([], "UTC")).toEqual([]);
  });
});

describe("library grouping", () => {
  const at = (d: string) => `${d}T12:00:00.000Z`;
  const clips = [
    clip({ mediaId: "a", at: at("2026-11-26") }),
    clip({ mediaId: "b", at: at("2026-11-24") }),
    clip({ mediaId: "c", at: at("2026-11-17") }),
    clip({ mediaId: "d", at: at("2026-11-10"), folder: "Upper body" }),
    clip({ mediaId: "e", at: at("2026-11-25"), folder: "Week of Nov 23" }),
  ];

  it("group param: week by default, folder and none kept, junk falls back; the URL leaves week out", () => {
    expect(parseLibraryParams({}).group).toBe("week");
    expect(parseLibraryParams({ group: "folder" }).group).toBe("folder");
    expect(parseLibraryParams({ group: "none" }).group).toBe("none");
    expect(parseLibraryParams({ group: "x" }).group).toBe("week");
    expect(libraryUrl({ group: "week" })).toBe("/library");
    expect(libraryUrl({ q: "a", group: "folder" })).toBe("/library?q=a&group=folder");
  });

  it("week: folder label if set, else the week of captured/created; newest section first, with counts", () => {
    const s = groupClips(clips, "week", "UTC");
    expect(s.map((x) => [x.title, x.count])).toEqual([["Week of Nov 23", 3], ["Week of Nov 16", 1], ["Upper body", 1]]);
    expect(s[0]!.clips.map((c) => c.mediaId)).toEqual(["a", "b", "e"]);
  });

  it("week uses the creator zone for the day", () => {
    const s = groupClips([clip({ at: "2026-11-29T23:00:00.000Z" })], "week", "Pacific/Auckland");
    expect(s[0]!.title).toBe("Week of Nov 30");
  });

  it("folder: labels newest first, unlabelled clips last under No folder", () => {
    const s = groupClips(clips, "folder", "UTC");
    expect(s.map((x) => [x.title, x.count])).toEqual([["Week of Nov 23", 1], ["Upper body", 1], ["No folder", 3]]);
  });

  it("Recently added: sections follow the upload order, so a clip added yesterday but recorded long ago comes first", () => {
    const added = [
      clip({ mediaId: "new-footage", at: "2026-11-30T09:00:00.000Z", addedAt: "2026-11-30T10:00:00.000Z" }),
      clip({ mediaId: "old-example", at: "2025-03-04T09:00:00.000Z", addedAt: "2026-12-03T20:00:00.000Z" }),
      clip({ mediaId: "mid", at: "2026-11-24T09:00:00.000Z", addedAt: "2026-11-24T10:00:00.000Z" }),
    ];
    expect(sectionOrderFor("newest")).toBe("added-desc");
    expect(sectionOrderFor("oldest")).toBe("added-asc");
    expect(sectionOrderFor("longest")).toBe("recorded");
    expect(groupClips(added, "week", "UTC", "added-desc").map((x) => x.title)).toEqual(["Week of Mar 3", "Week of Nov 30", "Week of Nov 23"]);
    expect(groupClips(added, "week", "UTC", "added-asc").map((x) => x.title)).toEqual(["Week of Nov 23", "Week of Nov 30", "Week of Mar 3"]);
    expect(groupClips(added, "week", "UTC").map((x) => x.title)).toEqual(["Week of Nov 30", "Week of Nov 23", "Week of Mar 3"]); // by recording
    expect(SORT_LABEL.newest).toBe("Recently added");
  });

  it("none: one flat section without a title; empty list: no sections", () => {
    expect(groupClips(clips, "none", "UTC")).toMatchObject([{ title: null, count: 5 }]);
    expect(groupClips([], "week", "UTC")).toEqual([]);
  });

  it("Shown under: the chips a clip is listed in (same rules as the chip queries)", () => {
    expect(clipChipLabels({ role: "final", lifecycle: "archived", exampleFor: "workout" })).toEqual(["Examples", "Archived"]);
    expect(clipChipLabels({ role: "final", lifecycle: "new", exampleFor: "physique" })).toEqual(["Examples"]); // marked before F33 archived examples
    expect(clipChipLabels({ role: "final", lifecycle: "new", exampleFor: null })).toEqual(["Unsorted"]);
    expect(clipChipLabels({ role: "final", lifecycle: "ready", exampleFor: null })).toEqual(["Ready"]);
    expect(clipChipLabels({ role: "raw", lifecycle: "new", exampleFor: null })).toEqual(["Raw takes"]);
    expect(clipChipLabels({ role: "raw", lifecycle: "archived", exampleFor: "split-breakdown" })).toEqual(["Examples", "Archived"]); // uploaded as Raw, then marked
    expect(clipChipLabels({ role: "raw", lifecycle: "archived", exampleFor: null })).toEqual(["Archived"]);
    expect(clipChipLabels({ role: "raw", lifecycle: "used", exampleFor: null })).toEqual(["All"]);
    expect(clipChipLabels({ role: "final", lifecycle: "posted", exampleFor: null })).toEqual(["Posted"]);
  });
});
