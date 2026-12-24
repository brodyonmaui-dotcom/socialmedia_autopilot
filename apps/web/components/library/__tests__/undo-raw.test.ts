import { beforeEach, describe, expect, it, vi } from "vitest";

const readyAgainAction = vi.hoisted(() => vi.fn());
const unfileAction = vi.hoisted(() => vi.fn());
vi.mock("../../../app/library/clip-actions.js", () => ({ archiveClipsAction: vi.fn(), rawTakeAction: vi.fn(), readyAgainAction, unarchiveClipsAction: vi.fn() }));
vi.mock("../../../app/library/sort-actions.js", () => ({ fileAwayAction: vi.fn(), unfileAction }));
vi.mock("../../../app/review/ask-actions.js", () => ({ askForEditAction: vi.fn() }));

const { undoRawTake } = await import("../ClipActions.js");

beforeEach(() => vi.clearAllMocks());

describe("Undo of Raw take", () => {
  it("the clips that weren't sorted go back to not sorted, the rest to Ready", async () => {
    readyAgainAction.mockResolvedValue({ ok: true, ids: ["a", "b"] });
    unfileAction.mockResolvedValue({ ok: true });
    expect(await undoRawTake(["a", "b"], ["b"])).toMatchObject({ ok: true });
    expect(readyAgainAction).toHaveBeenCalledWith(["a", "b"]);
    expect(unfileAction).toHaveBeenCalledExactlyOnceWith(["b"]);
  });
  it("nothing to unsort: only back to Ready; a failed first step stops there", async () => {
    readyAgainAction.mockResolvedValueOnce({ ok: true, ids: ["a"] }).mockResolvedValueOnce({ ok: false, error: "x" });
    expect(await undoRawTake(["a"], [])).toMatchObject({ ok: true });
    expect(await undoRawTake(["a"], ["a"])).toMatchObject({ ok: false });
    expect(unfileAction).not.toHaveBeenCalled();
  });
});
