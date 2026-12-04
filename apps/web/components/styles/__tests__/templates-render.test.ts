import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_TALKING_STYLE, DEFAULT_TEMPLATE_OPTIONS, DEFAULT_AUTO_EDIT_DAILY } from "@autopilot/media/src/template-settings.js";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("../../../app/styles/actions.js", () => ({
  saveTemplateOptionsAction: vi.fn(),
  saveGymSplitAction: vi.fn(),
  saveTalkingStyleAction: vi.fn(),
  saveDailyAction: vi.fn(),
  requestTemplateLearnAction: vi.fn(),
  pollTemplateLearnAction: vi.fn(),
  acceptTemplateProposalAction: vi.fn(),
}));
vi.mock("../../../app/review/actions.js", () => ({ previewAutoPickAction: vi.fn(), queueAutoPickAction: vi.fn(), makeEditFromPicksForm: vi.fn() }));

const { TalkingForm } = await import("../TalkingForm.js");
const { SplitEditor } = await import("../SplitEditor.js");
const { TemplateCard } = await import("../TemplateCard.js");
const { TemplateLearnPanel } = await import("../TemplateLearnPanel.js");
const { DailyForm } = await import("../DailyForm.js");
const { MakeEditsSheet } = await import("../../review/MakeEditsSheet.js");

const sounds = [{ id: "s1", name: "Rain on a roof" }];
const example = (i: number) => ({ mediaId: `c000000${i}-0000-4000-8000-000000000001`, exampleFor: "day-breakdown" as const, name: `ex${i}.mp4`, durationS: 42, posterUrl: null, lifecycle: "archived", markedAt: "2026-12-01T10:00:00Z" });

describe("F33 styles render smoke (server markup)", () => {
  it("Yap tab: ambient sound with None, a level stepper, trim and hook toggles", () => {
    const html = renderToStaticMarkup(h(TalkingForm, { type: "yap", name: "Yap", style: DEFAULT_TALKING_STYLE, sounds }));
    expect(html).toContain("Ambient sound");
    expect(html).toContain(">None</option>");
    expect(html).toContain("Rain on a roof");
    expect(html).toContain("−30 dB");
    expect(html).toContain("Trim dead air");
    expect(html).toContain("Hook text at the start");
    expect(html).toMatch(/Trim dead air[\s\S]*role="switch"[^>]*aria-checked="true"/);
    expect(html).toContain("Save yap style");
  });

  it("My split: an empty state, then a day with its name field and the 11 muscles as chips", () => {
    expect(renderToStaticMarkup(h(SplitEditor, { split: { split: [] } }))).toContain("No split yet");
    const html = renderToStaticMarkup(h(SplitEditor, { split: { split: [{ name: "Push", muscles: ["Chest", "Shoulders", "Triceps"] }] } }));
    expect(html).toContain("Day 1 name");
    expect(html).toContain('value="Push"');
    for (const m of ["Chest", "Back", "Shoulders", "Biceps", "Triceps", "Forearms", "Quads", "Hamstrings", "Glutes", "Calves", "Abs"]) expect(html).toContain(`>${m}</button>`);
    expect(html.match(/aria-pressed="true"/g)?.length).toBe(3);
    expect(html).toContain("Add a day");
  });

  it("template card: the toggles that template reads, sound, learn section", () => {
    const html = renderToStaticMarkup(h(TemplateCard, { template: "day-breakdown", name: "Day breakdown", options: DEFAULT_TEMPLATE_OPTIONS["day-breakdown"], sounds, learn: { examples: [example(1)], learn: null } }));
    for (const t of ["Sets × reps under each exercise", "Closing pose", "Moody colour grade", "TikTok goes to my inbox"]) expect(html).toContain(t);
    expect(html).not.toContain("Running muscle tally");
    expect(html).toContain("Learn from examples");
    expect(html).toContain("ex1.mp4");
    expect(html).toContain("never posted or used as footage");
  });

  it("learn panel: no examples points to the Library; a finished learning shows the diff and Use these", () => {
    const empty = renderToStaticMarkup(h(TemplateLearnPanel, { template: "gym-edit", name: "Gym edit", data: { examples: [], learn: null } }));
    expect(empty).toContain("In the Library tap Select");
    const done = renderToStaticMarkup(
      h(TemplateLearnPanel, {
        template: "gym-edit",
        name: "Gym edit",
        data: { examples: [example(1)], learn: { status: "done", template: "gym-edit", exampleIds: [], requestedAt: "x", proposed: {} as never, changes: [{ field: "lengthS", label: "Length", from: "8–12 s", to: "9–13 s" }] } },
      }),
    );
    expect(done).toContain("What it learned");
    expect(done).toContain("8–12 s");
    expect(done).toContain(">Use these</button>");
    const working = renderToStaticMarkup(h(TemplateLearnPanel, { template: "gym-edit", name: "Gym edit", data: { examples: [example(1)], learn: { status: "running", template: "gym-edit", exampleIds: [], requestedAt: "x" } } }));
    expect(working).toContain("Measuring your examples");
  });

  it("daily: five switches", () => {
    const html = renderToStaticMarkup(h(DailyForm, { daily: DEFAULT_AUTO_EDIT_DAILY }));
    expect(html.match(/role="switch"/g)?.length).toBe(5);
    expect(html).toContain("A split breakdown once a week");
  });

  it("Make edits sheet: the template picker with the five choices", () => {
    const html = renderToStaticMarkup(h(MakeEditsSheet, { primary: true }));
    expect(html).toContain(">Make edits</button>");
    for (const t of ["Split breakdown", "Day breakdown", "Gym edit", "Talking (Yap/Trading)", "Beat montage (old)"]) expect(html).toContain(t);
    expect(html.match(/name="make-template"/g)?.length).toBe(5);
  });
});
