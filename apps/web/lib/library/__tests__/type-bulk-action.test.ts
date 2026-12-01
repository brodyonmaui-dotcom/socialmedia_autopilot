import { beforeEach, describe, expect, it, vi } from "vitest";

const ID = "c0000000-0000-4000-8000-000000000001";
const m = vi.hoisted(() => ({ requireSession: vi.fn(), getPool: vi.fn(), audit: vi.fn(), bulk: vi.fn(), restore: vi.fn() }));
vi.mock("../../auth/require.js", () => ({ requireSession: m.requireSession }));
vi.mock("../../db.js", () => ({ getPool: m.getPool }));
vi.mock("../../settings/audit.js", () => ({ writeSettingsAudit: m.audit }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@autopilot/db", () => ({ applyCreatorLifecycle: vi.fn() }));
vi.mock("../sort.js", () => ({ setVideoType: vi.fn(), setVideoTypeBulk: m.bulk, restoreVideoTypes: m.restore }));

const actions = await import("../../../app/library/sort-actions.js");

describe("bulk Set type actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.requireSession.mockResolvedValue({ id: "s" });
    m.getPool.mockReturnValue({});
  });
  it("need a session and touch nothing without one", async () => {
    m.requireSession.mockRejectedValue(new Error("NO_SESSION"));
    await expect(actions.setTypeBulkAction([ID], "workout")).rejects.toThrow("NO_SESSION");
    await expect(actions.restoreTypesAction([{ mediaId: ID, type: null }])).rejects.toThrow("NO_SESSION");
    expect(m.getPool).not.toHaveBeenCalled();
  });
  it("sets the type, audits once, and hands back the earlier types for Undo", async () => {
    m.bulk.mockResolvedValue({ changed: 2, previous: [{ mediaId: ID, type: null }] });
    const r = await actions.setTypeBulkAction([ID, ID, "junk"], "workout");
    expect(r).toEqual({ ok: true, changed: 2, previous: [{ mediaId: ID, type: null }] });
    expect(m.bulk).toHaveBeenCalledWith({}, [ID], "workout");
    expect(m.audit.mock.calls[0]![1]).toBe("Video type set to Workout on 2 clips");
  });
  it("'' clears; unknown types and empty selections are refused before any write", async () => {
    m.bulk.mockResolvedValue({ changed: 1, previous: [] });
    await actions.setTypeBulkAction([ID], "");
    expect(m.bulk).toHaveBeenCalledWith({}, [ID], null);
    expect(m.audit.mock.calls[0]![1]).toBe("Video type cleared on 1 clip");
    expect(await actions.setTypeBulkAction([ID], "dance")).toMatchObject({ ok: false });
    expect(await actions.setTypeBulkAction([], "yap")).toMatchObject({ ok: false });
    expect(m.bulk).toHaveBeenCalledTimes(1);
  });
  it("no audit row when nothing changed; a failure is a fixed message", async () => {
    m.bulk.mockResolvedValueOnce({ changed: 0, previous: [] });
    await actions.setTypeBulkAction([ID], "workout");
    expect(m.audit).not.toHaveBeenCalled();
    m.bulk.mockRejectedValueOnce(new Error("password=x"));
    const r = await actions.setTypeBulkAction([ID], "workout");
    expect(JSON.stringify(r)).not.toContain("password");
  });
  it("undo restores only well-formed entries", async () => {
    m.restore.mockResolvedValue(1);
    expect(await actions.restoreTypesAction([{ mediaId: ID, type: "workout" }, { mediaId: "bad", type: null }, { mediaId: ID, type: "dance" }])).toMatchObject({ ok: true, changed: 1 });
    expect(m.restore.mock.calls[0]![1]).toEqual([{ mediaId: ID, type: "workout" }]);
    expect(await actions.restoreTypesAction([])).toMatchObject({ ok: false });
  });
});
