import { describe, expect, it } from "vitest";
import {
  catchupCaptions,
  catchupTopic,
  catchupWeekOf,
  classifyReel,
  createCatchupPlanner,
  fileClassOf,
  guessCatchupVideoType,
  holdSeriesGaps,
  igShortcode,
  seriesOrdered,
  verdictElsewhere,
  type ClassifyContext,
  type IgReel,
  type TargetPost,
} from "../catchup.js";
import { DEFAULT_CADENCE } from "../cadence.js";
import { localDate } from "../time.js";
import { seriesOf } from "../series.js";

/** F28 Instagram catch-up: the pure rules (classification, matching, captions, series order, pace). */

const TZ = "UTC";
const NOW = new Date("2026-12-01T06:00:00Z");
const day = (d: number, h = 18) => new Date(Date.UTC(2026, 10, d, h)).toISOString(); // November 2026
const reel = (id: string, caption: string, d: number, o: Partial<IgReel> = {}): IgReel => ({
  id,
  caption,
  timestamp: day(d),
  permalink: `https://www.instagram.com/reel/Code${id}/`,
  productType: "REELS",
  audioType: "ORIGINAL_SOUND",
  sharedToFeed: true,
  hasFile: true,
  ...o,
});
/** The adapters' captionPrefix (NFC, no hashtags, lower case, 60 chars), restated so core tests stay dependency-free. */
const prefixOf = (c: string) => c.normalize("NFC").replace(/#[^\s#]+/gu, " ").replace(/\s+/gu, " ").trim().toLowerCase().slice(0, 60).trim();
const missing = { verdict: "missing" as const, reason: "no posts to compare" };
const ctx = (o: Partial<ClassifyContext> = {}): ClassifyContext => ({ now: NOW, caughtUp: new Map(), excluded: new Set(), appPosted: new Set(), verdicts: { youtube: missing, tiktok: missing }, ...o });
const series = (n: number) => `Day ${n} of showing you what it takes to pass a 10k prop firm account. Not financial advice.\n\n#daytrading #nasdaq`;

describe("classification (fixtures: original, music, no url)", () => {
  it("file class from media_url + media_audio_type", () => {
    expect(fileClassOf({ hasFile: true, audioType: "ORIGINAL_SOUND" })).toBe("fetchable");
    expect(fileClassOf({ hasFile: true, audioType: "MUSIC" })).toBe("music-url");
    expect(fileClassOf({ hasFile: true, audioType: null })).toBe("music-url"); // unknown audio: the safe side
    expect(fileClassOf({ hasFile: false, audioType: "ORIGINAL_SOUND" })).toBe("no-file");
  });

  it("original → TikTok + YouTube drafts; music → needs your file for TikTok (inbox draft only with the music flag), YouTube skipped; no url → needs your file", () => {
    const original = classifyReel(reel("1", "Pull day, back is cooked", 20), ctx());
    expect(original.cls).toBe("fetchable");
    expect(original.platforms.youtube.plan).toBe("draft");
    expect(original.platforms.tiktok.plan).toBe("draft");

    // The rule (2026-12-01): only ORIGINAL_SOUND reels are downloaded.
    const music = classifyReel(reel("2", "Leg day with a song", 20, { audioType: "MUSIC" }), ctx());
    expect(music.cls).toBe("music-url");
    expect(music.platforms.tiktok.plan).toBe("needs-file");
    expect(music.platforms.youtube.plan).toBe("skip");
    const musicOn = classifyReel(reel("2", "Leg day with a song", 20, { audioType: "MUSIC" }), ctx({ musicInbox: true }));
    expect(musicOn.cls).toBe("music-url");
    expect(musicOn.platforms.tiktok.plan).toBe("inbox-draft");
    expect(musicOn.platforms.youtube.plan).toBe("skip");

    const noUrl = classifyReel(reel("3", "Chest day", 20, { hasFile: false, audioType: "MUSIC" }), ctx());
    expect(noUrl.cls).toBe("no-file");
    expect(noUrl.platforms.youtube.plan).toBe("needs-file");
    expect(noUrl.platforms.tiktok.plan).toBe("needs-file");
  });

  it("already elsewhere / check / skip rules", () => {
    const both = classifyReel(reel("4", "x", 20), ctx({ verdicts: { youtube: { verdict: "posted", id: "yt1", reason: "m" }, tiktok: { verdict: "posted", id: "tt1", reason: "m" } } }));
    expect(both.cls).toBe("already-elsewhere");
    const amb = classifyReel(reel("5", "x", 20), ctx({ verdicts: { youtube: { verdict: "check", reason: "weak" }, tiktok: { verdict: "posted", reason: "m" } } }));
    expect(amb.cls).toBe("check");
    expect(amb.platforms.youtube.plan).toBe("check"); // ambiguous: never drafted
    const partial = classifyReel(reel("6", "x", 20), ctx({ verdicts: { youtube: { verdict: "posted", reason: "m" }, tiktok: missing } }));
    expect(partial.cls).toBe("fetchable");
    expect(partial.platforms.tiktok.plan).toBe("draft");

    expect(classifyReel(reel("7", "x", 20), ctx({ caughtUp: new Map([["7", { mediaId: "m7", schedulable: true, lifecycle: "scheduled", items: { youtube: "draft", tiktok: "published" } }]]) }))).toMatchObject({ cls: "skip", reason: "caught up earlier", mediaId: "m7" });
    expect(classifyReel(reel("8", "x", 20), ctx({ excluded: new Set(["Code8"]) })).reason).toBe("excluded by you");
    expect(classifyReel(reel("9", "x", 20), ctx({ appPosted: new Set(["9"]) })).cls).toBe("skip");
    // Trading older than 30 days is skipped; a trading SERIES episode always stays.
    expect(classifyReel(reel("10", "November 2nd P/L +$806 #daytrading", 1, { timestamp: "2026-10-01T18:00:00.000Z" }), ctx()).reason).toMatch(/trading, older than 30 days/);
    expect(classifyReel(reel("11", series(3), 1, { timestamp: "2026-10-01T18:00:00.000Z" }), ctx()).cls).toBe("fetchable");
    expect(classifyReel(reel("12", "November 20th P/L +$300 #daytrading", 25), ctx()).cls).toBe("fetchable");
    expect(igShortcode("https://www.instagram.com/reel/AbC_12-x/")).toBe("AbC_12-x");
  });

  it("video type: trading words → trading; Day N … profitable → trading series; else null", () => {
    expect(guessCatchupVideoType("NQ long off the 15m BOS, P/L +$400")).toEqual({ videoType: "trading", tradingSeries: false });
    expect(guessCatchupVideoType("Day 14 of trying to be profitable")).toEqual({ videoType: "trading", tradingSeries: true });
    expect(guessCatchupVideoType("Pull day, back is cooked")).toEqual({ videoType: null, tradingSeries: false });
  });
});

describe("matching (caption prefix, YouTube length + date, similarity)", () => {
  const ig = { id: "ig1", caption: "Back day but every set is to failure\nand then some more text #gym #back", timestamp: day(10) };
  const t = (id: string, text: string, d: number, o: Partial<TargetPost> = {}): TargetPost => ({ id, text, timestamp: day(d), via: "platform", ...o });

  it("same caption prefix within ±10 days → posted; outside → not by prefix", () => {
    expect(verdictElsewhere(ig, [t("a", "Back day but every set is to failure #shorts", 14)], { prefixOf })).toMatchObject({ verdict: "posted", id: "a" });
    const far = verdictElsewhere(ig, [t("b", "Back day but every set is to failure", 25)], { prefixOf });
    expect(far.reason).not.toMatch(/caption match/);
  });

  it("YouTube: same length ±1 s within ±10 days → posted (even with another title)", () => {
    const yt = [t("v1", "something else entirely\n", 12, { durationS: 31.6 })];
    expect(verdictElsewhere(ig, yt, { prefixOf, durationS: 31 })).toMatchObject({ verdict: "posted", id: "v1" });
    expect(verdictElsewhere(ig, yt, { prefixOf, durationS: 29 }).verdict).toBe("missing");
    expect(verdictElsewhere(ig, [t("v2", "x\n", 30, { durationS: 31 })], { prefixOf, durationS: 31 }).verdict).toBe("missing"); // 20 days later
    expect(verdictElsewhere(ig, [t("v3", "x\n", 12, { durationS: 31, via: "outbox" })], { prefixOf, durationS: 31 }).verdict).toBe("missing"); // our own items: not by length
  });

  it("a weak similarity is check (never drafted); nothing older than the listing's coverage is missing", () => {
    const weak = verdictElsewhere({ id: "w", caption: "back day failure sets cooked forearms grip", timestamp: day(10) }, [t("c", "back day failure today legs tomorrow chest", 11)], { prefixOf });
    expect(weak.verdict).toBe("check");
    expect(verdictElsewhere(ig, [], { prefixOf, coverageFrom: day(15) }).verdict).toBe("check");
    expect(verdictElsewhere(ig, [], { prefixOf, coverageFrom: day(1) }).verdict).toBe("missing");
  });

  it("series: a different day number never matches; the same day does", () => {
    const d9 = { id: "d9", caption: series(9), timestamp: day(9) };
    expect(verdictElsewhere(d9, [t("x", series(8), 9)], { prefixOf }).verdict).toBe("missing");
    expect(verdictElsewhere(d9, [t("y", "Day 9 of what it takes to pass a 10k prop firm", 12)], { prefixOf }).verdict).toBe("posted");
  });
});

describe("captions and topic", () => {
  const free = (s: string) => !/Gold's Gym|Central Park/i.test(s);
  it("YouTube title ≤ 60 + 3 hashtags; TikTok ≤ 5 hashtags; trading keeps Not financial advice.", () => {
    const c = catchupCaptions(series(9), "Day 9 of showing you what it takes to pass a 10k prop firm account.");
    expect(c.youtube.title.length).toBeLessThanOrEqual(60);
    expect(c.youtube.caption.match(/#/g)).toHaveLength(3);
    expect(c.youtube.caption).toContain("Not financial advice.");
    expect(c.tiktok.caption.match(/#/g)!.length).toBeLessThanOrEqual(5);
    expect(c.tiktok.caption).toContain("Not financial advice.");
    expect(catchupCaptions("x", null)).toEqual({ youtube: { title: "", caption: "" }, tiktok: { caption: "" } });
  });

  it("topic = first line without hashtags/handles, places linted out (null when nothing is left)", () => {
    expect(catchupTopic("Pull day with @someone.else #gym\nmore", free)).toBe("Pull day with");
    expect(catchupTopic("Leg day, at Gold's Gym", free)).toBe("Leg day");
    expect(catchupTopic("Central Park run", free)).toBeNull();
  });
});

describe("done per platform (a clip made by an earlier run)", () => {
  const cu = (items: Record<string, string>, o: { schedulable?: boolean; lifecycle?: string } = {}) =>
    new Map([["r", { mediaId: "m1", schedulable: o.schedulable ?? true, lifecycle: o.lifecycle ?? "scheduled", items }]]);
  it("the platform it never reached is drafted from the existing clip; a rejected post is his call", () => {
    const p = classifyReel(reel("r", "Pull day", 20), ctx({ caughtUp: cu({ tiktok: "draft" }) }));
    expect(p).toMatchObject({ cls: "fetchable", mediaId: "m1" });
    expect(p.platforms.tiktok.plan).toBe("posted");
    expect(p.platforms.youtube.plan).toBe("draft");
    expect(classifyReel(reel("r", "Pull day", 20), ctx({ caughtUp: cu({ tiktok: "draft", youtube: "rejected" }) })).reason).toBe("caught up earlier");
    // Instagram no longer gives the file: the clip has it already.
    expect(classifyReel(reel("r", "Pull day", 20, { hasFile: false }), ctx({ caughtUp: cu({ tiktok: "draft" }) })).platforms.youtube.plan).toBe("draft");
  });

  it("a clip that can't be scheduled any more (0019: posted / archived) → check, never drafted", () => {
    const p = classifyReel(reel("r", "Pull day", 20), ctx({ caughtUp: cu({ tiktok: "published" }, { schedulable: false, lifecycle: "posted" }) }));
    expect(p.platforms.youtube).toEqual({ plan: "check", reason: "the clip is posted now: add it to youtube by hand if you still want it" });
    expect(p.cls).toBe("check");
  });

  it("series per platform: Day 4 is music (TikTok needs a file), Day 5 was drafted on YouTube only → TikTok waits, then drafts once Day 4 is there", () => {
    const d4 = reel("d4", series(4), 4, { audioType: "MUSIC" });
    const d5 = reel("d5", series(5), 5);
    const caughtUp = new Map([["d5", { mediaId: "m5", schedulable: true, lifecycle: "scheduled", items: { youtube: "draft" } }]]);
    const run = (tiktokD4: "missing" | "posted") =>
      holdSeriesGaps([
        classifyReel(d4, ctx({ caughtUp, verdicts: { youtube: missing, tiktok: tiktokD4 === "posted" ? { verdict: "posted", reason: "m" } : missing } })),
        classifyReel(d5, ctx({ caughtUp })),
      ]);
    const before = run("missing");
    expect(before[0]!.platforms.tiktok.plan).toBe("needs-file");
    expect(before[1]!.platforms.tiktok).toEqual({ plan: "hold", reason: "waits for Day 4 on tiktok" });
    expect(before[1]!.platforms.youtube.plan).toBe("posted"); // drafted earlier
    expect(before[1]!.cls).not.toBe("skip"); // still open: the next run looks again
    const after = run("posted"); // he posted Day 4 on TikTok himself
    expect(after[1]!.platforms.tiktok.plan).toBe("draft");
    expect(after[1]!.mediaId).toBe("m5");
  });
});

describe("series order and holds", () => {
  it("oldest first, series re-seated in day order", () => {
    const rows = [reel("a", series(10), 5), reel("b", "Leg day", 6), reel("c", series(9), 7), reel("d", series(8), 8)];
    expect(seriesOrdered(rows, (r) => r.timestamp, (r) => seriesOf(r.caption)).map((r) => r.id)).toEqual(["d", "b", "c", "a"]);
  });

  it("an episode that can't be drafted (check / needs file) holds the later ones on that platform only", () => {
    const plans = [
      classifyReel(reel("d8", series(8), 8), ctx()),
      classifyReel(reel("d9", series(9), 9, { hasFile: false }), ctx()),
      classifyReel(reel("d10", series(10), 10), ctx({ verdicts: { youtube: missing, tiktok: { verdict: "check", reason: "weak" } } })),
      classifyReel(reel("d11", series(11), 11), ctx()),
    ];
    holdSeriesGaps(plans);
    expect(plans.map((p) => p.platforms.youtube.plan)).toEqual(["draft", "needs-file", "hold", "hold"]);
    expect(plans.map((p) => p.platforms.tiktok.plan)).toEqual(["draft", "needs-file", "check", "hold"]);
    expect(plans[3]!.platforms.youtube.reason).toBe("waits for Day 9 on youtube");
    expect(plans[3]!.cls).toBe("check");
  });
});

describe("pace + slots (createCatchupPlanner)", () => {
  const planner = (existing: Parameters<typeof createCatchupPlanner>[0]["existing"] = []) => createCatchupPlanner({ cadence: DEFAULT_CADENCE, timeZone: TZ, now: NOW, existing });

  it("TikTok ≤ 2/day, YouTube ≤ 3/day, strictly increasing (queue order = posting order), after the 2 h lead", () => {
    const p = planner();
    const tt = Array.from({ length: 6 }, () => p.pick("tiktok")!);
    const yt = Array.from({ length: 6 }, () => p.pick("youtube")!);
    const perDay = (xs: string[]) => [...xs.reduce((m, x) => m.set(localDate(new Date(x), TZ), (m.get(localDate(new Date(x), TZ)) ?? 0) + 1), new Map<string, number>()).values()];
    expect(perDay(tt)).toEqual([2, 2, 2]);
    expect(perDay(yt)).toEqual([3, 3]);
    for (const xs of [tt, yt]) for (let i = 1; i < xs.length; i++) expect(Date.parse(xs[i]!)).toBeGreaterThan(Date.parse(xs[i - 1]!));
    expect(Date.parse(tt[0]!)).toBeGreaterThanOrEqual(NOW.getTime() + 2 * 3_600_000);
  });

  it("caps and other posts hold: a day already at the TikTok cap of 2 gets no catch-up; the cursor continues after earlier catch-up posts", () => {
    const today = localDate(NOW, TZ);
    const full = [
      { platform: "tiktok" as const, scheduledFor: `${today}T12:00:00.000Z` },
      { platform: "tiktok" as const, scheduledFor: `${today}T16:00:00.000Z` },
    ];
    expect(localDate(new Date(planner(full).pick("tiktok")!), TZ)).not.toBe(today);
    const later = { platform: "youtube" as const, scheduledFor: "2026-12-09T15:00:00.000Z", catchup: true };
    expect(Date.parse(planner([later]).pick("youtube")!)).toBeGreaterThan(Date.parse(later.scheduledFor));
  });

  it("TikTok inbox drafts ≤ 3/day even with a higher pace", () => {
    const p = createCatchupPlanner({ cadence: { ...DEFAULT_CADENCE, dailyCaps: { ...DEFAULT_CADENCE.dailyCaps, tiktok: 10 } }, timeZone: TZ, now: NOW, existing: [], pace: { youtube: 3, tiktok: 6, tiktokInboxDrafts: 3 } });
    const xs = Array.from({ length: 6 }, () => p.pick("tiktok", { inboxDraft: true })!);
    expect(new Set(xs.slice(0, 3).map((x) => localDate(new Date(x), TZ))).size).toBe(1);
    expect(localDate(new Date(xs[3]!), TZ)).not.toBe(localDate(new Date(xs[2]!), TZ));
  });

  it("week of an instant = the creator-local Monday", () => {
    expect(catchupWeekOf("2026-12-03T10:00:00Z", TZ)).toBe("2026-11-30");
  });
});
