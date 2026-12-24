import { describe, expect, it } from "vitest";
import { asQueue, type OpenAsk } from "@autopilot/media/src/cloud-queue.js";
import { askedNote, askTitle, buildClaudeList, type RedoInput } from "../asks.js";

const now = new Date("2026-12-22T16:00:00Z");
const ask = (id: string, over: Partial<OpenAsk> = {}): OpenAsk => ({ id, at: "2026-12-22T15:50:00Z", style: "gym-edit", words: "30 seconds", clipIds: ["c"], part: null, first: false, editIds: [], remake: null, cant: null, gone: false, clips: [{ id: "c", name: "curls-fixed.mp4", durationS: 40, videoType: "workout", lifecycle: "ready", hasPoster: true }], filing: false, lastError: null, ...over });
const redo = (id: string, over: Partial<RedoInput> = {}): RedoInput => ({ id, mediaId: `m-${id}`, title: "Bicep day", style: "gym-edit", said: "Text higher up", chips: [], clipUrl: "/x", posterUrl: null, byClaude: true, failed: false, cant: null, at: "2026-12-22T15:40:00Z", sent: "20 min ago", ...over });
const list = (o: { asks?: OpenAsk[]; redos?: RedoInput[]; queue?: object; now?: Date; startable?: boolean }) => buildClaudeList({ asks: o.asks ?? [], redos: o.redos ?? [], queue: asQueue(o.queue ?? {}), now: o.now ?? now, timeZone: "UTC", agoText: () => "10 min ago", startable: o.startable });

describe("Claude's list", () => {
  it("the one marked first, what he sent back, then what he asked for; what can't be made comes last with the reason", () => {
    const l = list({ asks: [ask("first", { first: true }), ask("b"), ask("c", { cant: "No talking clip fits." })], redos: [redo("new", { at: "2026-12-22T15:45:00Z" }), redo("old")] });
    expect(l.rows.map((r) => r.id)).toEqual(["first", "old", "new", "b", "c"]);
    expect(l.rows.at(-1)).toMatchObject({ cant: true, problem: "No talking clip fits.", when: "Couldn't be made" });
    expect(l.rows[0]).toMatchObject({ title: "Gym edit from curls-fixed", share: null, thumbId: "c" });
  });
  it("a redo Claude can't make stops waiting in line and says what's wrong", () => {
    const l = list({ redos: [redo("stuck", { cant: "The clip ends before the last rep." }), redo("next", { at: "2026-12-22T15:45:00Z" })] });
    expect(l.rows.map((r) => [r.id, r.cant, r.problem])).toEqual([["next", false, null], ["stuck", true, "The clip ends before the last rep."]]);
    expect(l.rows[1]!.when).toBe("Couldn't be made, it needs you");
    expect(list({ redos: [redo("stuck", { cant: "No." })] }).head).toMatch(/^Nothing on it right now/);
  });
  it("nobody at work: when it starts and when each should be ready, one after the other", () => {
    const l = list({ asks: [ask("a"), ask("b")] });
    expect(l.head).toBe("Claude starts around 4:48 PM.");
    expect(l.rows.map((r) => r.when)).toEqual(["Starts around 4:50 PM, ready around 5:00 PM", "Starts around 4:56 PM, ready around 5:05 PM"]);
  });
  it("being made: the bar, the step and the minutes left; it leads the list, the next one follows on", () => {
    const at = (min: number) => new Date(now.getTime() - min * 60_000).toISOString();
    const l = list({ asks: [ask("a"), ask("b")], queue: { seenAt: at(0), work: [{ id: "b", stage: "cutting", startedAt: at(3), stageAt: at(1) }] } });
    expect(l).toMatchObject({ live: true, head: "Claude is working on it now." });
    expect(l.rows[0]).toMatchObject({ id: "b", stage: "Cutting it", when: "About 3 min left", share: 0.5 });
    expect(l.rows[1]).toMatchObject({ id: "a", share: null, when: expect.stringMatching(/^Starts around 4:03 PM/) });
  });
  it("Claude's own idea shows while it's made, and a video on its way into Review is nearly done", () => {
    const at = now.toISOString();
    const l = list({ asks: [ask("a", { filing: true })], queue: { seenAt: at, work: [{ id: "own", name: "Slow rows", stage: "looking", startedAt: at, stageAt: at }] } });
    expect(l.rows.map((r) => [r.title, r.stage])).toEqual([["Slow rows", "Looking at the footage"], ["Gym edit from curls-fixed", "On its way into Review"]]);
  });
  it("a session that should have started and didn't is said plainly; after hours it's tomorrow", () => {
    const l = list({ asks: [ask("a", { at: "2026-12-22T14:00:00Z" })], queue: { seenAt: "2026-12-22T13:00:00Z", leftAt: "2026-12-22T13:00:00Z" }, now: new Date("2026-12-22T16:20:00Z") });
    expect(l).toMatchObject({ late: true, head: "Claude should have started at 3:48 PM and hasn't checked in. The next try is around 4:48 PM." });
    expect(list({ asks: [ask("a")], now: new Date("2026-12-22T23:00:00Z") }).rows[0]!.when).toBe("Starts tomorrow around 8:50 AM, ready around 9:00 AM");
    expect(list({}).head).toMatch(/^Nothing on it right now\./);
  });
  it("the app can start Claude: a button while nobody is there, then a start in a minute or two", () => {
    const idle = list({ asks: [ask("a")], startable: true });
    expect(idle).toMatchObject({ canStart: true, head: "Claude starts around 4:48 PM." });
    expect(list({ asks: [ask("a")] }).canStart).toBe(false); // not set up
    const l = list({ asks: [ask("a")], startable: true, queue: { starts: ["2026-12-22T15:59:30Z"] } });
    expect(l).toMatchObject({ canStart: false, late: false, head: "Claude is getting ready. It starts in a minute or two." });
    expect(l.rows[0]!.when).toBe("Starts around 4:04 PM, ready around 4:10 PM");
    expect(list({ asks: [ask("a")], startable: true, now: new Date("2026-12-22T16:45:00Z") }).canStart).toBe(false); // it comes by itself in 3 minutes
  });
  it("words after sending: its place, the time, and what happened to the clip", () => {
    const l = list({ asks: [ask("a"), ask("b")] });
    expect(askedNote(l, "b", { moved: 1 })).toBe("On Claude's list, number 2. Starts around 4:56 PM, ready around 5:05 PM. The clip moved from Ready to Raw takes.");
    expect(askedNote(l, "a", { existing: true })).toMatch(/^It's already on Claude's list, number 1\./);
    expect(askedNote(null, "a")).toBe("It's on Claude's list.");
    expect(askTitle(ask("a", { clips: [], style: null }))).toBe("Claude picks the clips and the style");
  });
});
