import { beforeEach, describe, expect, it, vi } from "vitest";

const NO_SESSION = new Error("NO_SESSION");
const ID = "c0000000-0000-4000-8000-000000000001";
const m = vi.hoisted(() => ({ requireSession: vi.fn(), getPool: vi.fn(), markAsExample: vi.fn(), unmarkExample: vi.fn() }));
vi.mock("../../../lib/auth/require.js", () => ({ requireSession: m.requireSession }));
vi.mock("../../../lib/db.js", () => ({ getPool: m.getPool }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@autopilot/media/src/auto-edit-store.js", async () => ({
  ...(await vi.importActual<object>("@autopilot/media/src/template-settings.js")),
  EXAMPLE_MARK_MAX: 20,
  isExampleFor: (v: unknown) => ["day-breakdown", "talking", "workout"].includes(String(v)),
  markAsExample: m.markAsExample,
  unmarkExample: m.unmarkExample,
}));

const actions = await import("../actions.js");

describe("library style-example actions (F33)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.requireSession.mockResolvedValue({ id: "s" });
    m.getPool.mockReturnValue({ query: vi.fn() });
  });

  it("need a session", async () => {
    m.requireSession.mockRejectedValue(NO_SESSION);
    await expect(actions.markExampleAction([ID], "day-breakdown")).rejects.toBe(NO_SESSION);
    await expect(actions.unmarkExampleAction([ID])).rejects.toBe(NO_SESSION);
    expect(m.getPool).not.toHaveBeenCalled();
  });

  it("mark: valid ids and a target only; the store's words come back", async () => {
    expect(await actions.markExampleAction([], "day-breakdown")).toEqual({ ok: false, reason: "Pick at least one video." });
    expect(await actions.markExampleAction(["junk"], "day-breakdown")).toEqual({ ok: false, reason: "Pick at least one video." });
    expect(await actions.markExampleAction([ID], "bogus")).toEqual({ ok: false, reason: "Choose what the example teaches." });
    expect(await actions.markExampleAction(Array.from({ length: 21 }, (_, i) => `c0000000-0000-4000-8000-${String(i).padStart(12, "0")}`), "talking")).toEqual({ ok: false, reason: "Pick at most 20 videos." });
    expect(m.markAsExample).not.toHaveBeenCalled();
    m.markAsExample.mockResolvedValue({ ok: true, marked: 1, rejectedPosts: 0 });
    expect(await actions.markExampleAction([ID, ID], "day-breakdown")).toEqual({ ok: true, marked: 1 });
    expect(m.markAsExample).toHaveBeenCalledWith(expect.anything(), [ID], "day-breakdown");
    m.markAsExample.mockResolvedValue({ ok: false, error: "One of these clips is being posted right now." });
    expect(await actions.markExampleAction([ID], "workout")).toEqual({ ok: false, reason: "One of these clips is being posted right now." });
    m.markAsExample.mockRejectedValue(new Error("boom"));
    expect(await actions.markExampleAction([ID], "workout")).toEqual({ ok: false, reason: "Something went wrong. Nothing was changed." });
  });

  it("unmark: clears the mark", async () => {
    expect(await actions.unmarkExampleAction(["x"])).toEqual({ ok: false, reason: "Pick at least one video." });
    m.unmarkExample.mockResolvedValue({ ok: true, unmarked: 1 });
    expect(await actions.unmarkExampleAction([ID])).toEqual({ ok: true, unmarked: 1 });
    expect(m.unmarkExample).toHaveBeenCalledWith(expect.anything(), [ID]);
  });
});
