import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { initialState, reducer, type EditorState } from "../../../lib/studio/editor-state.js";

vi.mock("../../../app/studio/actions.js", () => ({ queueStudioRenderAction: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }), usePathname: () => "/studio", useSearchParams: () => new URLSearchParams() }));
const { StudioEditor } = await import("../StudioEditor.js");
const { ClipInspector } = await import("../ClipStrip.js");
const { Timeline } = await import("../Timeline.js");

const project = (): EditorState => {
  let s = initialState();
  s = reducer(s, { type: "addClip", mediaId: "11111111-1111-4111-8111-111111111111", name: "Squat set", durationS: 8 });
  s = reducer(s, { type: "addClip", mediaId: "22222222-2222-4222-8222-222222222222", name: "Chart walk", durationS: 8 });
  return reducer(s, { type: "setSound", sound: { soundId: "33333333-3333-4333-8333-333333333333", name: "Demo beat", durationS: 20 } });
};

describe("studio render smoke", () => {
  it("one timeline (a single playhead slider), under the preview, then the clip list, then the panel", () => {
    const html = renderToStaticMarkup(h(StudioEditor, { clips: [], sounds: [], initial: project() }));
    expect(html.match(/aria-label="Playhead"/g)).toHaveLength(1);
    expect(html).not.toContain('type="range"'); // the old second scrubber is gone
    expect(html.match(/<video/g)).toHaveLength(1);
    expect(html.match(/<audio/g)).toHaveLength(1); // always mounted, even before a sound is picked
    const order = ["<video", 'aria-label="Playhead"', "Clips in this video", 'aria-label="Edit panel"', ">Export<"].map((k) => html.indexOf(k));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(html).toContain("Demo beat"); // the sound lane
  });

  it("an empty project still mounts the media elements and names the next step", () => {
    const html = renderToStaticMarkup(h(StudioEditor, { clips: [], sounds: [] }));
    expect(html.match(/<video/g)).toHaveLength(1);
    expect(html.match(/<audio/g)).toHaveLength(1);
    expect(html).toContain("Add a clip to start.");
    expect(html).toContain("Add clips");
  });

  it("the selected clip's inspector has Trim (off until a handle moves), Reset and the trim handles", () => {
    const s = project();
    const html = renderToStaticMarkup(h(ClipInspector, { clip: s.clips[0]!, index: 0, count: 2, canSplit: true, onSplit: () => {}, onClose: () => {}, dispatch: () => {} }));
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Trim<\/button>/);
    expect(html).toContain(">Reset</button>");
    expect(html).toContain('aria-label="Clip 1 trim start"');
    expect(html).toContain('aria-label="Clip 1 trim end"');
    expect(html).toContain("Using the whole clip");
    expect(html).not.toContain(">Cancel</button>");
  });

  it("the timeline is a labelled slider with a play button", () => {
    const s = project();
    const html = renderToStaticMarkup(h(Timeline, { clips: s.clips, texts: [], sound: null, total: 16, t: 4, playing: false, selected: null, onTogglePlay: () => {}, onScrubStart: () => {}, onScrub: () => {}, onScrubEnd: () => {}, onSeek: () => {}, onSelect: () => {} }));
    expect(html).toContain('role="slider"');
    expect(html).toContain('aria-valuetext="0:04.0 of 0:16.0"');
    expect(html).toContain('aria-label="Play"');
    expect(html).toContain("touch-action:none");
  });
});

/** Same hard rules as the ui/ scan, for the Studio's own components. */
const DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const FILES = readdirSync(DIR).filter((f) => f.endsWith(".tsx"));
const literals = (f: string) => (readFileSync(join(DIR, f), "utf8").match(/"[^"\n]*"|`[^`]*`/g) ?? []).join(" ");

describe("studio static scan", () => {
  it.each(FILES)("%s: token radii, no monospace, no ad-hoc shadows, no green", (f) => {
    const s = literals(f);
    for (const t of s.match(/(?<![\w-])(?:[\w-]+:)*rounded(?:-[\w[\]/.-]+)?(?![\w-])/g) ?? []) expect(t.replace(/^.*:/, "")).toMatch(/^rounded-(?:[tblr]-)?(?:ds-(?:xs|sm|md|lg|xl|bar)|full)$/);
    expect(s).not.toMatch(/\bfont-mono\b|\bshadow-(sm|md|lg|xl|2xl)\b|shadow-\[|-(green|emerald|lime)-/);
  });
});
