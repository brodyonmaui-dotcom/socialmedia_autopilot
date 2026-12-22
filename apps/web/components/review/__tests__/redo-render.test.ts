import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("../../../app/review/actions.js", () => ({ redoWithFeedbackAction: vi.fn() }));
vi.mock("../../../app/styles/actions.js", () => ({ removeLearnedAction: vi.fn(), resetLearnedAction: vi.fn() }));

const { RedoSheet } = await import("../RedoSheet.js");
const { LearnedPanel } = await import("../../styles/LearnedPanel.js");

describe("F31 render smoke (server markup)", () => {
  it("Redo opens a sheet: the question, a 2,000-character box, the eight chips, Remember on by default", () => {
    const html = renderToStaticMarkup(h(RedoSheet, { mediaId: "c0000000-0000-4000-8000-000000000001", onDone: () => {} }));
    expect(html).toContain(">Redo</button>");
    expect(html).toContain("What should be different?");
    expect(html).toContain('maxLength="2000"');
    for (const label of ["Show actual reps", "Less walking between machines", "Faster cuts", "Slower cuts", "No text", "Different song", "Shorter", "Longer"]) expect(html).toContain(label);
    expect(html.match(/aria-pressed="false"/g)?.length).toBe(8);
    expect(html).toContain("Remember this for future edits");
    expect(html).toMatch(/role="switch"[^>]*aria-checked="true"/);
  });

  it("What the editor has learned: each sentence with Remove, and Reset; an empty state otherwise", () => {
    const html = renderToStaticMarkup(
      h(LearnedPanel, {
        type: "workout",
        learned: [
          { key: "requireReps", text: "Only uses moments where you're doing reps." },
          { key: "note:0", text: "Your note: “Show the sets”" },
        ],
      }),
    );
    expect(html).toContain("Only uses moments where you&#x27;re doing reps.");
    expect(html.match(/>Remove</g)?.length).toBe(2);
    expect(html).toContain("Reset what it learned");
    expect(renderToStaticMarkup(h(LearnedPanel, { type: "physique", learned: [] }))).toContain("Nothing yet");
  });
});
