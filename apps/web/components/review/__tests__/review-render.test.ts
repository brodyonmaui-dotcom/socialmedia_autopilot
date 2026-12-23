import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock("../../../app/review/actions.js", () => ({ keepVersionAction: vi.fn(), discardReviewAction: vi.fn(), pollEditsAction: vi.fn() }));
vi.mock("../../../app/review/ask-actions.js", () => ({ askForEditAction: vi.fn(), askFirstAction: vi.fn(), removeAskAction: vi.fn(), claudeListAction: vi.fn(), askMomentAction: vi.fn(), skipMomentAction: vi.fn() }));
vi.mock("../../../app/styles/actions.js", () => ({ forgetClaudeAction: vi.fn(), tellClaudeAction: vi.fn() }));

const { ClaudeList } = await import("../ClaudeList.js");
const { Moments } = await import("../Moments.js");
const { AskSheet } = await import("../AskSheet.js");
const { DiscardSheet } = await import("../DiscardSheet.js");
const { EditJobs } = await import("../EditJobs.js");
const { ClaudeMemory } = await import("../../styles/ClaudeMemory.js");

const row = { id: "r1", kind: "redo" as const, title: "Bicep day", said: "Text higher up", chips: ["Shorter"], thumbId: "m1", clips: [], share: null, stage: null, when: "Starts around 8:48 AM, ready around 8:55 AM", problem: null, cant: false, first: false, old: { mediaId: "m1", clipUrl: "/x", posterUrl: null, byClaude: true }, sent: "Sent back 20 min ago" };

describe("Claude's list", () => {
  it("one closed line per video in order, with a bar and the time left on the one being made", () => {
    const making = { ...row, id: "a1", kind: "ask" as const, title: "Gym edit from curls", said: "30 seconds", chips: [], old: null, share: 0.4, stage: "Cutting it", when: "About 4 min left" };
    const html = renderToStaticMarkup(h(ClaudeList, { initial: { rows: [making, row], head: "Claude is working on it now.", late: false, live: true, canStart: false } }));
    expect(html).toContain("Claude is working on it now.");
    expect(html).toMatch(/Gym edit from curls[^]*Cutting it\. About 4 min left[^]*aria-valuenow="40"[^]*Bicep day[^]*“Shorter\. Text higher up”[^]*Starts around 8:48 AM/);
    expect(html.match(/role="progressbar"/g)).toHaveLength(1);
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toMatch(/<video|Approve|Start now/);
  });
  it("empty: says when Claude starts, no list", () => {
    const html = renderToStaticMarkup(h(ClaudeList, { initial: { rows: [], head: "Nothing on it right now.", late: false, live: false, canStart: true } }));
    expect(html).toContain("Nothing on it right now.");
    expect(html).not.toContain("<ol");
    expect(html).toContain("Start now");
  });
  it("isn't listed a second time under the edits being made", () => {
    const job = { id: "r1", videoType: "workout", status: "queued", origin: "cloud-redo", error: null, resultMediaId: null, sourceCount: 2, replaces: "a", requestedAt: "", finishedAt: null, template: "gym-edit" } as never;
    expect(renderToStaticMarkup(h(EditJobs, { initial: [job], elsewhere: ["r1"] }))).toBe("");
    expect(renderToStaticMarkup(h(EditJobs, { initial: [job] }))).toContain("Waiting for Claude");
  });
  it("Make an edit: a style drop-down, a box to talk or type into, Send; no clip count to fail on", () => {
    const html = renderToStaticMarkup(h(AskSheet, { primary: true }));
    for (const s of ["Claude decides", "Gym edit", "Day breakdown", "Split breakdown", "Talking video", "Trading edit"]) expect(html).toContain(`>${s}</option>`);
    expect(html).toContain("What do you want?");
    expect(html).toContain("Send to Claude");
    expect(html).not.toContain("unused clip");
  });
  it("moments: each with its quote, where it is, Make this and Skip; nothing when there are none", () => {
    const m = { id: "x", mediaId: "m", title: "Why he quit counting", why: "One clear idea", said: "I stopped counting", inS: 61, outS: 92.5, span: "1:01 to 1:32", clip: "talk", clipUrl: "/app/media/clip/m", hasPoster: false };
    const html = renderToStaticMarkup(h(Moments, { items: [m] }));
    expect(html).toMatch(/#t=61,92\.5[^]*Why he quit counting[^]*“I stopped counting”[^]*1:01 to 1:32[^]*Make this[^]*Skip/);
    expect(renderToStaticMarkup(h(Moments, { items: [] }))).toBe("");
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
