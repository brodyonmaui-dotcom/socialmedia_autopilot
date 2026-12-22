import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { makeItem, NOW } from "../../../lib/batches/__tests__/fixtures.js";
import { groupEntries, monthMatrix } from "../../../lib/calendar/model.js";
import { PlatformLogo, type Platform } from "../../ui/index.js";
import { MonthGrid } from "../MonthGrid.js";

/** The path/shape inside a platform's logo, to count how often it is drawn. */
const mark = (platform: Platform) => /<svg[^>]*>([\s\S]*)<\/svg>/.exec(renderToStaticMarkup(h(PlatformLogo, { platform })))![1]!;
const times = (html: string, part: string) => html.split(part).length - 1;

describe("MonthGrid", () => {
  const at = (platform: "youtube" | "tiktok", hour: string) =>
    makeItem({ mediaId: "a", platform, scheduledFor: `2026-11-18T${hour}:00:00Z` });
  const entries = groupEntries([at("tiktok", "18"), at("youtube", "15")], { timeZone: "UTC", now: NOW });
  const html = renderToStaticMarkup(h(MonthGrid, { weeks: monthMatrix("2026-11-01", "2026-11-18", entries), hrefFor: (d: string) => `/calendar?day=${d}`, label: "November" }));

  it("a video that goes to two platforms shows both logos (only the first one used to show)", () => {
    expect(entries).toHaveLength(1);
    // Once in the phone row and once in the desktop entry.
    expect(times(html, mark("youtube"))).toBe(2);
    expect(times(html, mark("tiktok"))).toBe(2);
    expect(times(html, mark("instagram"))).toBe(0);
  });

  it("says the platforms to a screen reader", () => {
    expect(html).toContain("2026-11-18, today: 2 posts (YouTube, TikTok)");
    expect(html).toContain("2026-11-19: nothing scheduled");
  });
});
