import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ReviewItem } from "@autopilot/media/src/auto-edit-store.js";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock("../../../app/review/actions.js", () => ({ keepVersionAction: vi.fn(), discardReviewAction: vi.fn(), pollEditsAction: vi.fn() }));
vi.mock("../../../app/styles/actions.js", () => ({ forgetClaudeAction: vi.fn(), tellClaudeAction: vi.fn() }));

const { WaitingList } = await import("../WaitingList.js");
const { DiscardSheet } = await import("../DiscardSheet.js");
const { EditJobs } = await import("../EditJobs.js");
const { ClaudeMemory } = await import("../../styles/ClaudeMemory.js");
const { waitingEdit } = await import("../../../lib/review/load.js");

const now = new Date("2026-12-22T17:00:00Z");
const item = (over: Partial<ReviewItem> = {}) =>
  ({ mediaId: "m1", videoType: "workout", durationS: 12.5, posterUrl: null, clipUrl: "/app/media/clip/m1", cloud: { caption: "Bicep day\n\n#gym", title: "Bicep day", note: null }, redo: { id: "r1", byClaude: true, failed: false, words: "Text higher up", chips: ["shorter"], at: "2026-12-22T16:40:00Z" }, ...over }) as ReviewItem;

describe("sent back with Redo", () => {
  it("one closed line per video: its name, what was said, when; no player and no approve button", () => {
    const html = renderToStaticMarkup(h(WaitingList, { items: [waitingEdit(item(), now)!] }));
    expect(html).toContain("Waiting for Claude");
    expect(html).toContain("Bicep day");
    expect(html).toContain("“Shorter. Text higher up”");
    expect(html).toContain("Sent 20 min ago");
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toMatch(/<video|Approve/);
    expect(renderToStaticMarkup(h(WaitingList, { items: [] }))).toBe("");
  });
  it("the app's own redo says it's being made; a failed try says Claude tries again", () => {
    const own = waitingEdit(item({ cloud: null, redo: { id: "r", byClaude: false, failed: false, words: null, chips: [], at: now.toISOString() } }), now)!;
    expect(own.name).toBe("Workout edit 0:13");
    const html = renderToStaticMarkup(h(WaitingList, { items: [own, { ...own, mediaId: "m2", byClaude: true, failed: true }] }));
    expect(html).toContain("Being redone");
    expect(html).toContain("Being made now");
    expect(html).toContain("Claude tries again next session");
    expect(waitingEdit(item({ redo: null }), now)).toBeNull();
  });
  it("isn't listed a second time under the edits being made", () => {
    const job = { id: "r1", videoType: "workout", status: "queued", origin: "cloud-redo", error: null, resultMediaId: null, sourceCount: 2, replaces: "a", requestedAt: "", finishedAt: null, template: "gym-edit" } as never;
    expect(renderToStaticMarkup(h(EditJobs, { initial: [job], elsewhere: ["r1"] }))).toBe("");
    expect(renderToStaticMarkup(h(EditJobs, { initial: [job] }))).toContain("Waiting for Claude");
  });
});

describe("Discard and what Claude remembers", () => {
  it("Discard asks why: one-tap reasons and a box, both optional", () => {
    const html = renderToStaticMarkup(h(DiscardSheet, { mediaId: "m1" }));
    expect(html).toContain("Why are you discarding it?");
    for (const label of ["Bad lighting", "Wrong sound", "Text is off", "Not my style"]) expect(html).toContain(label);
    expect(html).toContain('maxLength="2000"');
    expect(html).toContain("not deleted");
  });
  it("shows short rules with Remove; his long words stay folded away", () => {
    const rules = [{ id: "a", text: "Words on screen stay in the upper half.", scope: "gym" as const, at: "", from: [] }];
    const notes = [{ id: "n", text: "Alright, so first things first", at: "", videoType: "workout", kind: "redo" as const, about: "Bicep day" }];
    const html = renderToStaticMarkup(h(ClaudeMemory, { rules, notes, scope: "gym", type: "workout" }));
    expect(html).toContain("Words on screen stay in the upper half.");
    expect(html).toContain("1 new note from you");
    expect(html).not.toContain("Alright, so first");
    expect(html).toContain("Tell Claude something");
    expect(renderToStaticMarkup(h(ClaudeMemory, { rules: [], notes: [], scope: "talking", type: "yap" }))).toContain("Nothing yet");
  });
});
