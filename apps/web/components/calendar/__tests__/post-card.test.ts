import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// Server actions are stubs here (no DB, no session); the Dialog's router is a stub too.
vi.mock("../../../app/calendar/actions.js", () => {
  const stub = vi.fn();
  return {
    alreadyPostedAction: stub, approveAllAction: stub, approveItemsAction: stub, editTextAction: stub, moveAction: stub, movePastDraftsAction: stub,
    moveTomorrowAction: stub, rejectItemsAction: stub, rescheduleMissedAction: stub,
  };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }), usePathname: () => "/calendar", useSearchParams: () => new URLSearchParams() }));

const { makeItem, NOW } = await import("../../../lib/batches/__tests__/fixtures.js");
const { groupEntries, linksFromHome } = await import("../../../lib/calendar/model.js");
const { Menu } = await import("../../ui/Menu.js");
const { menuItems, PostCard } = await import("../PostCard.js");
const { PastDraftsDialog } = await import("../PastDraftsDialog.js");

const ID = "11111111-1111-4111-8111-111111111111";
const past = { code: "time.past", severity: "block", message: "time is in the past", field: "time" } as const;
const links = linksFromHome("2026-11-13");

/** The ⋯ dots: filled circles big enough to see (the old zero-length strokes rendered blank). */
function dots(html: string): Array<{ r: number; fill: string }> {
  return [...html.matchAll(/<circle([^>]*)\/?>/g)].map((m) => ({ r: Number(/\br="([\d.]+)"/.exec(m[1]!)?.[1]), fill: /\bfill="([^"]+)"/.exec(m[1]!)?.[1] ?? "" }));
}

describe("the ⋯ menu trigger (F30: it looked empty)", () => {
  it("draws three visible filled dots in the text colour", () => {
    const html = renderToStaticMarkup(h(Menu, { label: "Actions for Leg day", items: [{ label: "Edit text", href: "/calendar" }] }));
    expect(html).toContain('aria-label="Actions for Leg day"');
    const d = dots(html);
    expect(d).toHaveLength(3);
    for (const c of d) {
      expect(c.fill).toBe("currentColor");
      expect(c.r).toBeGreaterThanOrEqual(1.5);
    }
  });

  it("shows on every PostCard with actions", () => {
    const [e] = groupEntries([makeItem({ scheduledFor: "2026-11-18T15:00:00Z" })], { timeZone: "UTC", now: NOW });
    const html = renderToStaticMarkup(h(PostCard, { entry: e!, back: "/calendar", links }));
    const trigger = /<button[^>]*aria-label="Actions for [^"]*"[^>]*>([\s\S]*?)<\/button>/.exec(html)?.[1] ?? "";
    expect(dots(trigger)).toHaveLength(3);
  });
});

describe("PostCard: Move to next open slot (F30)", () => {
  const [e] = groupEntries([makeItem({ id: ID, platform: "tiktok", scheduledFor: "2026-11-12T10:00:00Z", warnings: [past] as never })], { timeZone: "UTC", now: NOW });

  it("a past draft shows the reason and a visible button that opens the confirm (it never approves)", () => {
    const html = renderToStaticMarkup(h(PostCard, { entry: e!, back: "/calendar", links }));
    expect(html).toContain("time is in the past");
    expect(html).toContain("Move to next open slot");
    expect(html).toContain('aria-label="Move to next open slot: TikTok"');
    expect(html).toContain(`fixpast=${ID}`);
    expect(html).toContain("min-h-11"); // a 44 px tap target on phones
    expect(html).toContain("text-ds-accent-fg"); // AA blue text on the card, like "Already posted: drop it"
  });

  it("the ⋯ menu gets Move to next open <Platform> slot (a link, scroll kept) next to the disabled Can't approve", () => {
    const items = menuItems(e!, "/calendar", links);
    const move = items.find((i) => i.label === "Move to next open TikTok slot");
    expect(move).toMatchObject({ icon: "clock", scroll: false });
    expect(move!.href).toContain(`fixpast=${ID}`);
    expect(move!.action).toBeUndefined();
    expect(items.some((i) => i.label === "Can't approve TikTok: time is in the past" && i.disabled)).toBe(true);
    expect(items.some((i) => /^Approve/.test(i.label))).toBe(false);
  });

  it("an approvable draft gets neither", () => {
    const [ok] = groupEntries([makeItem({ scheduledFor: "2026-11-18T15:00:00Z" })], { timeZone: "UTC", now: NOW });
    expect(renderToStaticMarkup(h(PostCard, { entry: ok!, back: "/calendar", links }))).not.toContain("Move to next open slot");
    expect(menuItems(ok!, "/calendar", links).some((i) => /^Move to next open/.test(i.label))).toBe(false);
  });
});

describe("PastDraftsDialog (F30 confirm)", () => {
  const row = { id: ID, platform: "tiktok" as const, mediaId: "m", batchId: "b", weekStart: "2026-11-09", from: "2026-11-12T10:00:00.000Z", series: null, title: "Leg day" };

  it("single: the new time, 12-hour, with the platform name; it stays a draft", () => {
    const html = renderToStaticMarkup(h(PastDraftsDialog, { closeHref: "/calendar", back: "/calendar", rows: [{ ...row, to: "2026-11-13T18:30:00.000Z" }], timeZone: "UTC", single: true }));
    expect(html).toContain("Move to next open slot");
    expect(html).toContain("Move TikTok to <strong");
    expect(html).toContain("Fri, Nov 13 · 6:30 PM");
    expect(html).toContain("It stays a draft");
    expect(html).toContain(`name="itemId" value="${ID}"`);
  });

  it("no Day label when the title already says it", () => {
    const html = renderToStaticMarkup(h(PastDraftsDialog, { closeHref: "/calendar", back: "/calendar", rows: [{ ...row, title: "Day 10 of the climb", series: { key: "climb", day: 10 }, to: "2026-11-13T18:30:00.000Z" }], timeZone: "UTC", single: false }));
    expect(html).not.toContain(">Day 10</span>");
    expect(html).toContain("Day 10 of the climb");
  });

  it("all: each draft with its new time per platform, skipped ones say why and are not submitted", () => {
    const html = renderToStaticMarkup(
      h(PastDraftsDialog, {
        closeHref: "/calendar",
        back: "/calendar",
        rows: [
          { ...row, to: "2026-11-13T18:30:00.000Z" },
          { ...row, id: "22222222-2222-4222-8222-222222222222", platform: "youtube" as const, to: "2026-11-13T13:00:00.000Z", series: { key: "climb", day: 10 } },
          { ...row, id: "33333333-3333-4333-8333-333333333333", to: null, reason: "no-slot" as const },
        ],
        timeZone: "UTC",
        single: false,
      }),
    );
    expect(html).toContain("Move 2 past drafts");
    expect(html).toContain("Move 2</button>");
    expect(html).toContain(">Day 10</span>"); // the series label, since the title doesn't say it
    expect(html).toContain("no open slot in the next 30 days");
    expect(html).not.toContain('value="33333333-3333-4333-8333-333333333333"');
    expect(html).toContain("nothing is approved or posted");
  });
});
