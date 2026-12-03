import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_STYLES } from "@autopilot/media/src/style.js";

const NO_SESSION = new Error("NO_SESSION");
const m = vi.hoisted(() => ({
  requireSession: vi.fn(),
  getPool: vi.fn(),
  redirect: vi.fn(),
  setStyle: vi.fn(),
  getStyle: vi.fn(),
  setAutoEditMinQueue: vi.fn(),
  getAutoEditMinQueue: vi.fn(),
  refineStyle: vi.fn(),
  audit: vi.fn(),
  removeLearnedRule: vi.fn(),
  resetEditorRules: vi.fn(),
}));
vi.mock("../../../lib/auth/require.js", () => ({ requireSession: m.requireSession }));
vi.mock("../../../lib/db.js", () => ({ getPool: m.getPool }));
vi.mock("../../../lib/settings/audit.js", () => ({ writeSettingsAudit: m.audit }));
vi.mock("next/navigation", () => ({ redirect: m.redirect }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@autopilot/research", () => ({ refineStyle: m.refineStyle }));
vi.mock("@autopilot/media/src/auto-edit-store.js", () => ({
  AUTO_EDIT_MIN_QUEUE_MAX: 20,
  setStyle: m.setStyle,
  getStyle: m.getStyle,
  setAutoEditMinQueue: m.setAutoEditMinQueue,
  getAutoEditMinQueue: m.getAutoEditMinQueue,
  acceptStyleProposal: vi.fn(),
  getStyleLearn: vi.fn(),
  previewAutoPick: vi.fn(),
  queueAutoEdit: vi.fn(),
  requestStyleLearn: vi.fn(),
  removeLearnedRule: m.removeLearnedRule,
  resetEditorRules: m.resetEditorRules,
}));

const actions = await import("../actions.js");
const { formValues } = await import("../../../lib/styles/form.js");
const form = (o: Record<string, string>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(o)) fd.set(k, v);
  return fd;
};
const valid = () => {
  const v = formValues(DEFAULT_STYLES.workout) as unknown as Record<string, string | boolean>;
  const o: Record<string, string> = { type: "workout" };
  for (const [k, x] of Object.entries(v)) if (typeof x === "string") o[k] = x;
  if (v.beatSync) o.beatSync = "on";
  if (v.hookOn) o.hookOn = "on";
  return o;
};

describe("styles actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.requireSession.mockResolvedValue({ id: "s" });
    m.getPool.mockReturnValue({ query: vi.fn() });
  });

  it("every action needs a session and touches nothing without one", async () => {
    m.requireSession.mockRejectedValue(NO_SESSION);
    for (const c of [
      actions.saveStyleAction(form(valid())),
      actions.requestLearnAction("workout", ["x"]),
      actions.pollLearnAction("workout"),
      actions.acceptLearnAction("workout"),
      actions.refineAction("workout", "faster"),
      actions.saveProposedAction("workout", "{}"),
      actions.previewStyleAction(form({ type: "workout" })),
      actions.saveTopUpAction(form({ topUp: "3" })),
      actions.removeLearnedAction("workout", "requireReps"),
      actions.resetLearnedAction("workout"),
    ])
      await expect(c).rejects.toBe(NO_SESSION);
    expect(m.getPool).not.toHaveBeenCalled();
    expect(m.setStyle).not.toHaveBeenCalled();
  });

  it("save: out-of-bounds numbers never reach setStyle; good ones save and audit", async () => {
    await actions.saveStyleAction(form({ ...valid(), maxClips: "13" }));
    expect(m.setStyle).not.toHaveBeenCalled();
    expect(decodeURIComponent(String(m.redirect.mock.calls[0]![0]))).toContain("error=Clips per edit must be a whole number from 1 to 12.");
    m.setStyle.mockResolvedValue({ ok: true, style: DEFAULT_STYLES.workout, changes: [{ field: "maxClips", label: "Clips per edit", from: "up to 8", to: "up to 6" }] });
    await actions.saveStyleAction(form({ ...valid(), maxClips: "6" }));
    expect(m.setStyle).toHaveBeenCalledOnce();
    expect(m.audit).toHaveBeenCalledOnce();
    expect(String(m.redirect.mock.calls[1]![0])).toMatch(/^\/styles\?type=workout&note=/);
  });

  it("refine: with no ANTHROPIC_API_KEY the engine's own 'unchanged' answer comes back and nothing is saved", async () => {
    m.getStyle.mockResolvedValue(DEFAULT_STYLES.workout);
    m.refineStyle.mockResolvedValue({ style: DEFAULT_STYLES.workout, changed: false, changes: [], source: "unchanged", note: "AI isn't set up" });
    const r = await actions.refineAction("workout", "faster");
    expect(r).toMatchObject({ ok: true, changed: false, note: "AI isn't set up" });
    expect(m.refineStyle.mock.calls[0]![2].apiKey).toBeUndefined();
    expect(m.setStyle).not.toHaveBeenCalled();
  });

  it("top-up: whole 0..20 only; changes are audited", async () => {
    await actions.saveTopUpAction(form({ type: "workout", topUp: "21" }));
    expect(m.setAutoEditMinQueue).not.toHaveBeenCalled();
    m.getAutoEditMinQueue.mockResolvedValue(4);
    m.setAutoEditMinQueue.mockResolvedValue({ ok: true, value: 0 });
    await actions.saveTopUpAction(form({ type: "workout", topUp: "0" }));
    expect(m.setAutoEditMinQueue).toHaveBeenCalledWith(expect.anything(), 0);
    expect(m.audit.mock.calls[0]![1]).toBe("Auto edit daily top-up 4→0");
  });
  it("learned rules: remove one / reset all go through the store (which writes the audit); bad types are refused", async () => {
    m.removeLearnedRule.mockResolvedValue({ ok: true, rules: {} });
    expect(await actions.removeLearnedAction("workout", "note:0")).toEqual({ ok: true });
    expect(m.removeLearnedRule).toHaveBeenCalledWith(expect.anything(), "workout", "note:0");
    m.removeLearnedRule.mockResolvedValue({ ok: false, error: "That's already gone. Reload the page." });
    expect(await actions.removeLearnedAction("workout", "note:0")).toEqual({ ok: false, error: "That's already gone. Reload the page." });
    m.resetEditorRules.mockResolvedValue({ ok: true });
    expect(await actions.resetLearnedAction("physique")).toEqual({ ok: true });
    expect(await actions.resetLearnedAction("yap")).toMatchObject({ ok: false });
    m.resetEditorRules.mockRejectedValue(new Error("db down"));
    expect(await actions.resetLearnedAction("workout")).toMatchObject({ ok: false, error: expect.not.stringContaining("db down") });
  });
});
