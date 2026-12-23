import { describe, expect, it } from "vitest";
import { askFile } from "../cli.js";
import { formatState, todoLine } from "../state.js";

const base = { queue: { review: 2, ready: 5, scheduledVideos: 1, lastScheduledFor: null }, rules: [], rulesRemoved: [], notes: [], redos: [], recent: [], style: [], learnedBefore: [], recentCaptions: [], gymSplit: null, performance: null, phone: null };

describe("editor todo", () => {
  const clip = (o: object) => ({ lifecycle: "new", shown: [], note: null, ...o });
  const footage = { kind: "footage" };
  it("a scheduled run stops at once when there's nothing to do", () => {
    expect(todoLine({ ...base, queue: { review: 10 } }, [clip({})])).toMatch(/^nothing to do: .*room in Review 0/); // Review is full enough
    expect(todoLine(base, [clip({ note: { kind: "skip" } }), clip({ note: footage, shown: [[1, 9]] })])).toMatch(/^nothing to do: redos 0, asked for 0, long talks to go through 0, new words from him 0, room in Review 8, clips nobody looked at 0, looked at and unused 0$/);
  });
  it("redos and new words always count, footage only while there's room", () => {
    expect(todoLine({ ...base, queue: { review: 12 }, redos: [{}] }, [])).toMatch(/^work to do: redos 1/);
    expect(todoLine({ ...base, queue: { review: 12 }, notes: [{}, {}] }, [])).toMatch(/^work to do: .*new words from him 2/);
    expect(todoLine(base, [clip({}), clip({ note: footage }), clip({ lifecycle: "used", note: footage, shown: [[1, 9]] })])).toMatch(/^work to do: .*nobody looked at 1, looked at and unused 2$/);
  });
});

describe("his list", () => {
  const request = { id: "a1", style: null, words: "Slow Everlong, 30 seconds", first: true, lastError: null, part: null, clips: [{ id: "c1", durationS: 46, videoType: "workout", lifecycle: "ready", name: "curls.mp4" }] };
  it("what he asked for is work, however full Review is; so is a long talk nobody listened to", () => {
    const full = { ...base, queue: { review: 30 } };
    expect(todoLine({ ...full, asks: [request] }, [])).toMatch(/^work to do: redos 0, asked for 1/);
    const talk = { lifecycle: "new", shown: [], note: null, videoType: "yap", durationS: 300, heard: false };
    expect(todoLine(full, [talk])).toMatch(/^work to do: .*long talks to go through 1/);
    for (const no of [{ heard: true }, { durationS: 40 }, { videoType: "workout" }, { note: { kind: "skip" } }, { heard: undefined }]) expect(todoLine(full, [{ ...talk, ...no }])).toMatch(/^nothing to do/);
  });
  it("prints it in order with his words and clips, and starts a plan from it", () => {
    const out = formatState({ ...base, asks: [request, { ...request, id: "a2", first: false, style: "gym-edit", clips: [] }] });
    expect(out).toContain("- 1. a1 style: you decide · FIRST");
    expect(out).toContain("his words: Slow Everlong, 30 seconds");
    expect(out).toContain("clip c1 46s workout ready curls.mp4");
    expect(out).toMatch(/- 2\. a2 gym-edit[^]*clips: you pick/);
    expect(askFile(request)).toMatchObject({ askId: "a1", template: "gym-edit", videoType: "workout", edl: { clips: [{ mediaId: "c1", inS: 0, outS: 46, speed: 1 }] } });
    expect(askFile({ ...request, style: "talking", part: { mediaId: "t", inS: 60, outS: 95 }, clips: [{ id: "t", videoType: "trading", durationS: 600 }] })).toMatchObject({ template: "talking", videoType: "trading", edl: { clips: [{ mediaId: "t", inS: 60, outS: 95 }] } });
  });
});

describe("editor state, in plain lines", () => {
  it("says only what there is", () => {
    expect(formatState(base)).toBe("queue: 2 in Review, 5 ready, 1 scheduled");
  });

  it("prints his words whole, the old plan of a redo, and his own videos per format", () => {
    const long = "text up high please ".repeat(40).trim();
    const out = formatState({
      ...base,
      phone: { ready: true, devices: 0, last: null },
      rules: [{ id: "r1", scope: "gym", text: "Words stay in the upper half." }],
      notes: [{ id: "n1", kind: "discard", about: "Leg day", videoType: "workout", text: long }],
      redos: [
        {
          redoId: "red-1",
          template: "gym-edit",
          videoType: "workout",
          requestedAt: "2026-12-22T16:04:00.000Z",
          feedback: long,
          chips: ["Text too low"],
          lastError: null,
          previous: {
            title: "Old title",
            caption: "old caption",
            edl: { clips: [{ mediaId: "c1", inS: 2, outS: 12, speed: 1 }], texts: [{ text: "One\nset", startS: 0, endS: 3, y: 0.7 }], sound: { soundId: "s1", offsetS: 4, volume: 0.2 }, originalVolume: 1 },
          },
        },
      ],
      style: [
        { id: "v1", format: "gym-edit", mine: true, durationS: 22, text: "One row set, dark" },
        { id: "v2", format: "gym-edit", mine: false, durationS: 11, text: null },
      ],
      recent: [{ id: "12345678-aaaa", template: "talking", version: "B", status: "done", outcome: "posted", title: "T", results: [{ platform: "youtube", views: 1200 }], discardedBecause: null, error: null }],
      performance: { days: 180, findings: ["Instagram: clips under 15 s got 1.8× the median views (n = 14 vs 22)."], platforms: [{ platform: "youtube", posts: 3, medianViews: 1000, best: [{ mediaId: "m1", hook: "Hook", day: "2026-12-01", durationS: 12, views: 5000, timesMedian: 5, engagementPct: 4.2, shares: 3, saves: null, avgWatchS: null }] }] },
    });
    expect(out).toContain("phone: no device signed up");
    expect(out).toContain("- [r1] gym: Words stay in the upper half.");
    expect(out.split(long)).toHaveLength(3); // the note and the redo, both word for word
    expect(out).toContain('    cuts: c1 2-12\n    text: "One set" 0-3 y=0.7 classic\n    sound: s1 from 4s at 0.2, own sound 1');
    expect(out).toContain("gym-edit:\n- v1 HIS 22s One row set, dark\n- v2 example 11s (not looked at yet)");
    expect(out).toContain('- 12345678 talking B posted "T" · youtube 1,200 views');
    expect(out).toContain('- 5,000 views (5x) 12s 2026-12-01 "Hook" 4.2% engaged 3 shares video m1');
  });
});
