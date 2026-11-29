import { describe, expect, it } from "vitest";
import type { SortCard } from "../sort.js";
import { counterText, hintOf, initSort, lengthText, metaLine, nextType, preticked, refusedText, shortDate, sortReducer, toCardView, undoText, type SortCardView, type SortState } from "../sort-view.js";

const card = (id: string, day: number, o: Partial<SortCard> = {}): SortCard => ({
  mediaId: id,
  label: `clip-${id}`,
  hasPoster: true,
  durationS: 42,
  folder: null,
  videoType: null,
  at: new Date(Date.UTC(2026, 10, day, 12)).toISOString(),
  postedHints: [],
  ...o,
});
const views = (cs: SortCard[]) => cs.map((c) => toCardView(c, "UTC"));
const start = (): SortState => initSort(views([card("a", 1), card("b", 2, { postedHints: [{ platform: "instagram", publishedAt: "2026-11-20T18:00:00.000Z", permalink: "https://example.invalid/p/1" }] }), card("c", 3)]), 3);
const ids = (s: SortState) => s.cards.map((c) => c.mediaId);

describe("words", () => {
  it("counter", () => {
    expect(counterText(12)).toBe("12 left to sort");
    expect(counterText(1)).toBe("1 left to sort");
    expect(counterText(0)).toBe("All sorted");
  });
  it("dates, lengths, meta", () => {
    expect(shortDate("2026-11-20T18:00:00.000Z", "UTC")).toBe("Nov 20");
    expect(shortDate("2026-11-20T23:30:00.000Z", "Pacific/Auckland")).toBe("Nov 21");
    expect(shortDate("nope", "UTC")).toBe("");
    expect(lengthText(42.4)).toBe("0:42");
    expect(lengthText(65)).toBe("1:05");
    expect(lengthText(null)).toBeNull();
    expect(metaLine({ length: "0:42", date: "Nov 20" })).toBe("0:42 · Nov 20");
    expect(metaLine({ length: null, date: "Nov 20" })).toBe("Nov 20");
  });
  it("the pre-tick hint names the platform and day and links the post", () => {
    const h = [{ platform: "instagram" as const, publishedAt: "2026-11-20T18:00:00.000Z", permalink: "https://example.invalid/p/1" }];
    expect(hintOf(h, "UTC")).toEqual({ text: "Looks posted on Instagram, Nov 20", href: "https://example.invalid/p/1" });
    expect(hintOf([...h, { platform: "tiktok", publishedAt: "2026-11-21T10:00:00.000Z", permalink: "https://example.invalid/p/2" }], "UTC")!.text).toBe("Looks posted on Instagram and TikTok, Nov 20");
    expect(hintOf([], "UTC")).toBeNull();
  });
  it("type chips: tapping the current one clears it", () => {
    expect(nextType(null, "yap")).toBe("yap");
    expect(nextType("yap", "yap")).toBeNull();
    expect(nextType("yap", "workout")).toBe("workout");
  });
  it("undo and refusal texts", () => {
    expect(undoText(1, "posted")).toBe("Filed 1 clip as Posted already");
    expect(undoText(3, "archived")).toBe("Filed 3 clips as Archived");
    expect(refusedText([{ mediaId: "a", reason: "on the calendar" }, { mediaId: "b", reason: "went out" }, { mediaId: "c", reason: "x" }], (id) => `clip-${id}`)).toBe("clip-a: on the calendar · clip-b: went out · and 1 more");
  });
});

describe("card view", () => {
  it("pre-tick = a hint; only those are pre-ticked", () => {
    const s = start();
    expect(preticked(s.cards)).toEqual(["b"]);
    expect(s.cards[1]!.hint!.text).toBe("Looks posted on Instagram, Nov 20");
    expect(s.cards[0]!.length).toBe("0:42");
  });
});

describe("optimistic list", () => {
  it("a tap removes the card at once and the counter drops; success leaves an Undo for those clips", () => {
    let s = sortReducer(start(), { type: "file", ids: ["a"] });
    expect(ids(s)).toEqual(["b", "c"]);
    expect(s.remaining).toBe(2);
    s = sortReducer(s, { type: "filed", ids: ["a"], to: "posted", refused: [] });
    expect(s.notice).toEqual({ kind: "undo", ids: ["a"], to: "posted" });
    expect(ids(s)).toEqual(["b", "c"]);
  });
  it("a refused clip comes back in order with the reason; the others stay filed", () => {
    let s = sortReducer(start(), { type: "file", ids: ["a", "b"] });
    s = sortReducer(s, { type: "filed", ids: ["a", "b"], to: "ready", refused: [{ mediaId: "a", reason: "it's on the calendar" }] });
    expect(ids(s)).toEqual(["a", "c"]);
    expect(s.remaining).toBe(2);
    expect(s.notice).toEqual({ kind: "error", text: "Filed 1 clip as Ready to post. Not filed: clip-a: it's on the calendar" });
  });
  it("a failed call restores every card", () => {
    let s = sortReducer(start(), { type: "file", ids: ["a", "c"] });
    s = sortReducer(s, { type: "failed", ids: ["a", "c"], reason: "Something went wrong. Try again." });
    expect(ids(s)).toEqual(["a", "b", "c"]);
    expect(s.remaining).toBe(3);
    expect(s.notice).toEqual({ kind: "error", text: "Something went wrong. Try again." });
  });
  it("Undo puts the clips back where they were", () => {
    let s = sortReducer(start(), { type: "file", ids: ["b"] });
    s = sortReducer(s, { type: "filed", ids: ["b"], to: "archived", refused: [] });
    s = sortReducer(s, { type: "undone", ids: ["b"], refused: [] });
    expect(ids(s)).toEqual(["a", "b", "c"]);
    expect(s.remaining).toBe(3);
    expect(s.notice).toEqual({ kind: "info", text: "Put 1 clip back" });
  });
  it("a refused Undo keeps the card filed and says why", () => {
    let s = sortReducer(start(), { type: "file", ids: ["b"] });
    s = sortReducer(s, { type: "undone", ids: ["b"], refused: [{ mediaId: "b", reason: "it went out" }] });
    expect(ids(s)).toEqual(["a", "c"]);
    expect(s.notice).toEqual({ kind: "error", text: "Couldn't undo: it went out" });
  });
  it("unloaded clips still count: 60 shown of 75", () => {
    const s = initSort(views([card("a", 1)]), 75);
    expect(sortReducer(s, { type: "file", ids: ["a"] }).remaining).toBe(74);
  });
  it("filing an unknown id changes nothing", () => {
    const s = start();
    expect(sortReducer(s, { type: "file", ids: ["zzz"] })).toBe(s);
  });
  it("the type chip updates the card", () => {
    const s = sortReducer(start(), { type: "type", id: "c", videoType: "trading" });
    expect(s.cards.find((c) => c.mediaId === "c")!.videoType).toBe("trading");
  });
});

describe("bulk select", () => {
  it("select all pre-ticked, select all on the page, clear; filing drops the picked ones", () => {
    let s = sortReducer(start(), { type: "selecting", on: true });
    s = sortReducer(s, { type: "selectIds", ids: preticked(s.cards) });
    expect(s.selected).toEqual(["b"]);
    s = sortReducer(s, { type: "selectIds", ids: s.cards.map((c: SortCardView) => c.mediaId) });
    expect(s.selected.sort()).toEqual(["a", "b", "c"]);
    s = sortReducer(s, { type: "select", id: "a", on: false });
    expect(s.selected.sort()).toEqual(["b", "c"]);
    s = sortReducer(s, { type: "file", ids: s.selected });
    expect(s.selected).toEqual([]);
    expect(ids(s)).toEqual(["a"]);
    expect(sortReducer(sortReducer(start(), { type: "selectIds", ids: ["a"] }), { type: "clearSelection" }).selected).toEqual([]);
  });
  it("leaving select mode clears the picks; unknown ids are not selectable", () => {
    let s = sortReducer(start(), { type: "selectIds", ids: ["a", "nope"] });
    expect(s.selected).toEqual(["a"]);
    s = sortReducer(s, { type: "selecting", on: false });
    expect(s.selected).toEqual([]);
  });
});
