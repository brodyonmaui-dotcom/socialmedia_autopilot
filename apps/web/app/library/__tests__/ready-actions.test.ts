import { beforeEach, describe, expect, it, vi } from "vitest";

/** "Ready to post" answers the form and never redirects: a redirect starts the upload page over, with the uploads on it. */
const redirect = vi.hoisted(() => vi.fn());
const approveAndSchedule = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/auth/require.js", () => ({ requireSession: vi.fn(async () => ({ id: "s" })) }));
vi.mock("../../../lib/db.js", () => ({ getPool: vi.fn() }));
vi.mock("../../../lib/library/approve-and-schedule.js", () => ({ approveAndSchedule, scheduleNote: () => "Scheduled 1 post." }));
vi.mock("next/navigation", () => ({ redirect }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const { approveAndScheduleAction } = await import("../ready-actions.js");
const ID = "c0000000-0000-4000-8000-000000000001";
const form = (fields: Record<string, string>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
};

beforeEach(() => vi.clearAllMocks());

describe("approveAndScheduleAction", () => {
  it("answers with the note, or the reason; no redirect either way", async () => {
    const full = { mediaId: ID, platform: "instagram", [`caption:${ID}`]: "words", intent: "draft" };
    approveAndSchedule.mockResolvedValueOnce({});
    expect(await approveAndScheduleAction(form(full))).toEqual({ ok: true, note: "Scheduled 1 post." });
    expect(approveAndSchedule.mock.calls[0]![1]).toMatchObject({ mediaIds: [ID], platforms: ["instagram"], overrides: { [ID]: { caption: "words" } }, approve: false });

    vi.spyOn(console, "error").mockImplementationOnce(() => {});
    approveAndSchedule.mockRejectedValueOnce(new Error("db"));
    expect(await approveAndScheduleAction(form(full))).toEqual({ ok: false, error: "Something went wrong. Check the calendar before trying again." });
    expect(await approveAndScheduleAction(form({ platform: "instagram" }))).toEqual({ ok: false, error: "Pick at least one clip." });
    expect(await approveAndScheduleAction(form({ mediaId: ID }))).toEqual({ ok: false, error: "Pick at least one platform." });
    expect(redirect).not.toHaveBeenCalled();
  });
});
