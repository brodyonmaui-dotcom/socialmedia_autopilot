import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../../app/calendar/actions.js", () => {
  const stub = vi.fn();
  return {
    alreadyPostedAction: stub, approveAllAction: stub, approveItemsAction: stub, editTextAction: stub, moveAction: stub, movePastDraftsAction: stub,
    moveTomorrowAction: stub, rejectItemsAction: stub, rescheduleMissedAction: stub,
  };
});
vi.mock("next/navigation", async (real) => ({ ...(await real<object>()), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

const { redirect } = await import("next/navigation");
const { linksFromHome } = await import("../../../lib/calendar/model.js");
const { DayDialog } = await import("../Dialogs.js");
const { refusalOf } = await import("../kept-form.js");

describe("forms he fills in (calendar)", () => {
  const fd = new FormData();
  it("a refusal and a lost connection become a reason to show; a redirect goes on", async () => {
    expect(await refusalOf(async () => ({ error: "Can't edit: already posted." }), fd)).toBe("Can't edit: already posted.");
    expect(await refusalOf(async () => {}, fd)).toBeNull();
    expect(await refusalOf(async () => Promise.reject(new TypeError("Load failed")), fd)).toMatch(/still here/);
    await expect(refusalOf(async () => redirect("/calendar?note=Saved"), fd)).rejects.toMatchObject({ digest: expect.stringContaining("NEXT_REDIRECT") });
  });

  it("the day sheet shows what the last action said (it covers the page)", () => {
    const props = { day: "2026-11-18", entries: [], closeHref: "/calendar", back: "/calendar", links: linksFromHome("2026-11-13"), draftsFirst: false };
    expect(renderToStaticMarkup(h(DayDialog, { ...props, result: "Can't reject that one." }))).toMatch(/<dialog[^]*Can&#x27;t reject that one\.[^]*<\/dialog>/);
  });
});
