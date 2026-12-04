import { beforeEach, describe, expect, it, vi } from "vitest";

const NO_SESSION = new Error("NO_SESSION");
const m = vi.hoisted(() => ({
  requireSession: vi.fn(),
  getPool: vi.fn(),
  setTemplateOptions: vi.fn(),
  setGymSplit: vi.fn(),
  setTalkingStyle: vi.fn(),
  setAutoEditDaily: vi.fn(),
  requestTemplateLearn: vi.fn(),
  getTemplateLearn: vi.fn(),
  acceptTemplateProposal: vi.fn(),
  placeSafe: vi.fn(),
  audit: vi.fn(),
}));
vi.mock("../../../lib/auth/require.js", () => ({ requireSession: m.requireSession }));
vi.mock("../../../lib/db.js", () => ({ getPool: m.getPool }));
vi.mock("../../../lib/settings/audit.js", () => ({ writeSettingsAudit: m.audit }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@autopilot/research", () => ({ refineStyle: vi.fn(), placeSafe: m.placeSafe }));
vi.mock("@autopilot/media/src/auto-edit-store.js", async () => ({
  ...(await vi.importActual<object>("@autopilot/media/src/template-settings.js")),
  setTemplateOptions: m.setTemplateOptions,
  setGymSplit: m.setGymSplit,
  setTalkingStyle: m.setTalkingStyle,
  setAutoEditDaily: m.setAutoEditDaily,
  requestTemplateLearn: m.requestTemplateLearn,
  getTemplateLearn: m.getTemplateLearn,
  acceptTemplateProposal: m.acceptTemplateProposal,
  AUTO_EDIT_MIN_QUEUE_MAX: 20,
}));

const actions = await import("../actions.js");

describe("F33 styles actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.requireSession.mockResolvedValue({ id: "s" });
    m.getPool.mockReturnValue({ query: vi.fn() });
  });

  it("every one needs a session and touches nothing without one", async () => {
    m.requireSession.mockRejectedValue(NO_SESSION);
    for (const c of [
      actions.saveTemplateOptionsAction("gym-edit", {}),
      actions.saveGymSplitAction({ split: [] }),
      actions.saveTalkingStyleAction("yap", {}),
      actions.saveDailyAction({}),
      actions.requestTemplateLearnAction("day-breakdown", ["x"]),
      actions.pollTemplateLearnAction("day-breakdown"),
      actions.acceptTemplateProposalAction("day-breakdown"),
    ])
      await expect(c).rejects.toBe(NO_SESSION);
    expect(m.getPool).not.toHaveBeenCalled();
    expect(m.setGymSplit).not.toHaveBeenCalled();
  });

  it("template options: only the three gym templates; the store's refusal comes back in its words", async () => {
    expect(await actions.saveTemplateOptionsAction("montage", {})).toEqual({ ok: false, error: "Pick a template from the list." });
    expect(m.setTemplateOptions).not.toHaveBeenCalled();
    m.setTemplateOptions.mockResolvedValue({ ok: true, options: {} });
    expect(await actions.saveTemplateOptionsAction("gym-edit", { grade: true })).toEqual({ ok: true });
    expect(m.setTemplateOptions).toHaveBeenCalledWith(expect.anything(), "gym-edit", { grade: true });
    m.setTemplateOptions.mockResolvedValue({ ok: false, error: "That sound isn't in Sounds any more. Pick another one." });
    expect(await actions.saveTemplateOptionsAction("day-breakdown", {})).toEqual({ ok: false, error: "That sound isn't in Sounds any more. Pick another one." });
  });

  it("My split: passes the place check, and the store's audit is the only audit", async () => {
    m.setGymSplit.mockResolvedValue({ ok: true, split: { split: [] } });
    expect(await actions.saveGymSplitAction({ split: [{ name: "Push", muscles: ["Chest"] }] })).toEqual({ ok: true });
    const opts = m.setGymSplit.mock.calls[0]![2] as { placeSafe: (t: string) => boolean };
    m.placeSafe.mockReturnValue(false);
    expect(opts.placeSafe("Somewhere")).toBe(false);
    expect(m.placeSafe).toHaveBeenCalledWith("Somewhere", expect.any(Array));
    expect(m.audit).not.toHaveBeenCalled();
    expect(await actions.saveGymSplitAction("junk")).toEqual({ ok: false, error: "That split couldn't be read. Nothing was changed." });
    m.setGymSplit.mockResolvedValue({ ok: false, error: "Day 1: the name looks like it names a place." });
    expect(await actions.saveGymSplitAction({ split: [] })).toEqual({ ok: false, error: "Day 1: the name looks like it names a place." });
  });

  it("talking style and daily go to the store; a thrown error becomes the fixed message", async () => {
    m.setTalkingStyle.mockResolvedValue({ ok: true, style: {} });
    expect(await actions.saveTalkingStyleAction("trading", { bedDb: -30 })).toEqual({ ok: true });
    expect(m.setTalkingStyle).toHaveBeenCalledWith(expect.anything(), "trading", { bedDb: -30 });
    expect(await actions.saveTalkingStyleAction("workout", {})).toEqual({ ok: false, error: "Pick Yap or Trading." });
    m.setAutoEditDaily.mockRejectedValue(new Error("db down"));
    expect(await actions.saveDailyAction({ dayBreakdown: true })).toEqual({ ok: false, error: "Something went wrong. Nothing was changed. Try again." });
  });

  it("learn from examples: request, poll, accept", async () => {
    m.requestTemplateLearn.mockResolvedValue({ ok: true });
    expect(await actions.requestTemplateLearnAction("split-breakdown", ["a", "b"])).toEqual({ ok: true });
    expect(m.requestTemplateLearn).toHaveBeenCalledWith(expect.anything(), "split-breakdown", ["a", "b"]);
    expect(await actions.requestTemplateLearnAction("montage", ["a"])).toEqual({ ok: false, error: "Pick a template from the list." });
    m.getTemplateLearn.mockResolvedValue({ status: "done" });
    expect(await actions.pollTemplateLearnAction("talking")).toEqual({ status: "done" });
    expect(await actions.pollTemplateLearnAction("junk")).toBeNull();
    m.acceptTemplateProposal.mockResolvedValue({ ok: false, error: "There's no finished suggestion to use yet." });
    expect(await actions.acceptTemplateProposalAction("talking")).toEqual({ ok: false, error: "There's no finished suggestion to use yet." });
    m.acceptTemplateProposal.mockResolvedValue({ ok: true, params: {}, changes: [] });
    expect(await actions.acceptTemplateProposalAction("talking")).toEqual({ ok: true });
  });
});
