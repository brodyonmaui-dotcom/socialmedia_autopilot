import { beforeEach, describe, expect, it, vi } from "vitest";

const NO_SESSION = new Error("NO_SESSION");
const SESSION = { id: "5e5510e0-0000-4000-8000-000000000001" };
const ID = "c0000000-0000-4000-8000-000000000001";
const m = vi.hoisted(() => ({
  requireSession: vi.fn(),
  getPool: vi.fn(),
  applyCreatorLifecycle: vi.fn(),
  listReviewItems: vi.fn(),
  redoAutoEdit: vi.fn(),
  discardAutoEdit: vi.fn(),
  queueAutoEdit: vi.fn(),
  approveAndSchedule: vi.fn(),
  redirect: vi.fn(),
  feedbackContext: vi.fn(),
  redoWithFeedback: vi.fn(),
  interpretFeedback: vi.fn(),
  requestCloudRedo: vi.fn(),
}));

vi.mock("../../../lib/auth/require.js", () => ({ requireSession: m.requireSession }));
vi.mock("../../../lib/db.js", () => ({ getPool: m.getPool }));
vi.mock("next/navigation", () => ({ redirect: m.redirect }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@autopilot/db", () => ({ applyCreatorLifecycle: m.applyCreatorLifecycle }));
vi.mock("@autopilot/research", () => ({ interpretFeedback: m.interpretFeedback, blocklistFromEnv: () => [] }));
vi.mock("@autopilot/media/src/auto-edit-store.js", async () => ({
  ...(await vi.importActual<object>("@autopilot/media/src/feedback.js")),
  feedbackContext: m.feedbackContext,
  redoWithFeedback: m.redoWithFeedback,
  listReviewItems: m.listReviewItems,
  redoAutoEdit: m.redoAutoEdit,
  discardAutoEdit: m.discardAutoEdit,
  queueAutoEdit: m.queueAutoEdit,
  autoEditStatus: vi.fn(async () => []),
  previewAutoPick: vi.fn(),
  queueAutoPick: vi.fn(),
}));
vi.mock("@autopilot/media/src/cloud-edits.js", () => ({ requestCloudRedo: m.requestCloudRedo }));
vi.mock("../../../lib/library/approve-and-schedule.js", () => ({ approveAndSchedule: m.approveAndSchedule, scheduleNote: () => "Scheduled 3 posts" }));
vi.mock("../../../lib/review/load.js", () => ({ judgeCaption: () => ({ label: "Caption looks fine", tone: "ok" }) }));

const actions = await import("../actions.js");
const form = (o: Record<string, string | string[]>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(o)) for (const x of Array.isArray(v) ? v : [v]) fd.append(k, x);
  return fd;
};

describe("review actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.getPool.mockReturnValue({ query: vi.fn() });
    m.requireSession.mockResolvedValue(SESSION);
    m.requestCloudRedo.mockResolvedValue(null); // not one of Claude's
  });

  it("every action needs a session and touches nothing without one", async () => {
    m.requireSession.mockRejectedValue(NO_SESSION);
    const calls = [
      actions.approveReviewAction(form({ mediaId: ID, platform: "instagram" })),
      actions.redoReviewAction(ID),
      actions.redoWithFeedbackAction(ID, { feedback: "x", chips: ["reps"], remember: true }),
      actions.discardReviewAction(ID),
      actions.pollEditsAction([ID]),
      actions.judgeCaptionAction("x"),
      actions.previewAutoPickAction(),
      actions.queueAutoPickAction(),
      actions.makeEditFromPicksForm(form({ mediaId: ID })),
    ];
    for (const c of calls) await expect(c).rejects.toBe(NO_SESSION);
    expect(m.getPool).not.toHaveBeenCalled();
    expect(m.approveAndSchedule).not.toHaveBeenCalled();
  });

  it("approve: moves review → ready first, then the normal approve-and-schedule path with the typed caption", async () => {
    m.listReviewItems.mockResolvedValue([{ mediaId: ID, tiktokAsDraft: false }]);
    m.applyCreatorLifecycle.mockResolvedValue([{ mediaId: ID, ok: true, from: "review", to: "ready", changed: true }]);
    m.approveAndSchedule.mockResolvedValue({ scheduled: 3, stayed: [], skipped: 0 });
    const r = await actions.approveReviewAction(form({ mediaId: ID, platform: ["instagram", "tiktok", "youtube"], caption: "Slow reps.", title: "Slow reps" }));
    expect(r).toEqual({ ok: true, note: "Scheduled 3 posts" });
    expect(m.applyCreatorLifecycle).toHaveBeenCalledWith(expect.anything(), [ID], { kind: "approve" });
    expect(m.applyCreatorLifecycle.mock.invocationCallOrder[0]).toBeLessThan(m.approveAndSchedule.mock.invocationCallOrder[0]!);
    expect(m.approveAndSchedule.mock.calls[0]![1]).toMatchObject({ mediaIds: [ID], platforms: ["instagram", "tiktok", "youtube"], overrides: { [ID]: { caption: "Slow reps.", title: "Slow reps" } }, approve: true, tiktokInbox: [] });
  });

  it("approve: an in-app-music edit sends its TikTok post to the inbox as a draft", async () => {
    m.listReviewItems.mockResolvedValue([{ mediaId: ID, tiktokAsDraft: true }]);
    m.applyCreatorLifecycle.mockResolvedValue([{ mediaId: ID, ok: true, from: "review", to: "ready", changed: true }]);
    m.approveAndSchedule.mockResolvedValue({ scheduled: 1, stayed: [], skipped: 0 });
    await actions.approveReviewAction(form({ mediaId: ID, platform: "tiktok", caption: "x" }));
    expect(m.approveAndSchedule.mock.calls[0]![1]).toMatchObject({ tiktokInbox: [ID] });
  });

  it("approve: refuses bad input and videos that left Review, scheduling nothing", async () => {
    expect(await actions.approveReviewAction(form({ mediaId: "nope", platform: "instagram" }))).toMatchObject({ ok: false });
    expect(await actions.approveReviewAction(form({ mediaId: ID }))).toEqual({ ok: false, error: "Pick at least one platform." });
    m.listReviewItems.mockResolvedValue([]);
    expect(await actions.approveReviewAction(form({ mediaId: ID, platform: "instagram" }))).toMatchObject({ ok: false });
    m.listReviewItems.mockResolvedValue([{ mediaId: ID, tiktokAsDraft: false }]);
    m.applyCreatorLifecycle.mockResolvedValue([{ mediaId: ID, ok: false, reason: "It changed meanwhile." }]);
    expect(await actions.approveReviewAction(form({ mediaId: ID, platform: "instagram" }))).toEqual({ ok: false, error: "It changed meanwhile." });
    expect(m.approveAndSchedule).not.toHaveBeenCalled();
  });

  it("approve: a failure inside the pipeline is a fixed message, never the raw error", async () => {
    m.listReviewItems.mockResolvedValue([{ mediaId: ID, tiktokAsDraft: false }]);
    m.applyCreatorLifecycle.mockRejectedValue(new Error("password=hunter2"));
    const r = await actions.approveReviewAction(form({ mediaId: ID, platform: "instagram" }));
    expect(r).toMatchObject({ ok: false });
    expect(JSON.stringify(r)).not.toContain("hunter2");
  });

  it("redo and discard pass the engine's plain-words answer through", async () => {
    m.redoAutoEdit.mockResolvedValue({ ok: true, id: "j1", existing: false });
    expect(await actions.redoReviewAction(ID)).toEqual({ ok: true, id: "j1" });
    m.discardAutoEdit.mockResolvedValue({ ok: false, error: "Already gone." });
    expect(await actions.discardReviewAction(ID)).toEqual({ ok: false, error: "Already gone." });
    expect(await actions.redoReviewAction("bad")).toMatchObject({ ok: false });
  });

  it("redo with feedback: reads it with the video's context, queues with Remember (default on), answers in plain words", async () => {
    const ctx = { ok: true, autoEditId: "a1", type: "workout", style: { type: "workout" }, rules: { requireReps: false }, context: { shotSources: [] } };
    m.feedbackContext.mockResolvedValue(ctx);
    m.interpretFeedback.mockResolvedValue({ styleChanges: {}, rules: { requireReps: true }, note: "Show the reps", source: "keywords", reason: null });
    m.redoWithFeedback.mockResolvedValue({ ok: true, id: "j2", existing: false, remembered: true, summary: ["Only moments where you're doing reps"] });
    const r = await actions.redoWithFeedbackAction(ID, { feedback: " Show the reps ", chips: ["reps", "bogus"] });
    expect(r).toMatchObject({ ok: true, id: "j2" });
    expect((r as { note: string }).note).toMatch(/^Making a new version.*Only moments where you're doing reps.*remember/);
    expect(m.interpretFeedback.mock.calls[0]![0]).toMatchObject({ feedback: "Show the reps", chips: ["reps"], type: "workout" });
    expect(m.redoWithFeedback.mock.calls[0]![1]).toMatchObject({ mediaId: ID, feedback: "Show the reps", chips: ["reps"], remember: true, interpretation: { rules: { requireReps: true } } });
    await actions.redoWithFeedbackAction(ID, { chips: [], remember: false });
    expect(m.interpretFeedback).toHaveBeenCalledTimes(1); // nothing to read: a plain redo
    expect(m.redoWithFeedback.mock.calls[1]![1]).toMatchObject({ remember: false, interpretation: null });
  });

  it("redo with feedback: refuses too-long text and videos that can't be redone; a crash is a fixed message", async () => {
    expect(await actions.redoWithFeedbackAction(ID, { feedback: "x".repeat(2001) })).toMatchObject({ ok: false, error: expect.stringMatching(/2000/) });
    expect(await actions.redoWithFeedbackAction("nope", {})).toMatchObject({ ok: false });
    m.feedbackContext.mockResolvedValue({ ok: false, error: "Only auto edits can be redone. Open it in Studio instead." });
    expect(await actions.redoWithFeedbackAction(ID, { feedback: "faster" })).toEqual({ ok: false, error: "Only auto edits can be redone. Open it in Studio instead." });
    expect(m.redoWithFeedback).not.toHaveBeenCalled();
    m.feedbackContext.mockRejectedValue(new Error("password=hunter2"));
    const r = await actions.redoWithFeedbackAction(ID, { feedback: "faster" });
    expect(r).toMatchObject({ ok: false });
    expect(JSON.stringify(r)).not.toContain("hunter2");
  });

  it("a video Claude made: Redo waits for its next session and never reaches the app's own editor", async () => {
    m.requestCloudRedo.mockResolvedValue({ ok: true, id: "c1", existing: false, remembered: true });
    expect(await actions.redoReviewAction(ID)).toEqual({ ok: true, id: "c1" });
    expect(await actions.redoWithFeedbackAction(ID, { feedback: " Start on the first rep ", chips: ["reps", "bogus"] })).toMatchObject({ ok: true, id: "c1", note: expect.stringMatching(/Claude/) });
    expect(m.requestCloudRedo.mock.calls[1]![2]).toMatchObject({ feedback: "Start on the first rep", chips: ["reps"], remember: true });
    m.requestCloudRedo.mockResolvedValue({ ok: false, error: "It left Review." });
    expect(await actions.redoWithFeedbackAction(ID, { feedback: "x" })).toEqual({ ok: false, error: "It left Review." });
    for (const f of [m.redoAutoEdit, m.redoWithFeedback, m.feedbackContext, m.interpretFeedback]) expect(f).not.toHaveBeenCalled();
  });

  it("Library 'Make an edit': queues manual origin with the chosen type and redirects to Review with a note", async () => {
    m.queueAutoEdit.mockResolvedValue({ ok: true, id: "j1", existing: false });
    await actions.makeEditFromPicksForm(form({ mediaId: [ID, ID, "junk"], videoType: "physique" }));
    expect(m.queueAutoEdit).toHaveBeenCalledWith(expect.anything(), { videoType: "physique", sourceIds: [ID], template: "montage", origin: "manual" });
    expect(m.redirect.mock.calls[0]![0]).toMatch(/^\/review\?note=/);
    m.queueAutoEdit.mockResolvedValue({ ok: false, error: "Pick at most 40 clips." });
    await actions.makeEditFromPicksForm(form({ mediaId: ID, videoType: "bogus" }));
    expect(m.queueAutoEdit.mock.calls[1]![1].videoType).toBe("workout");
    expect(decodeURIComponent(String(m.redirect.mock.calls[1]![0]))).toBe("/review?error=Pick at most 40 clips.");
  });
});

describe("F33 template actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.requireSession.mockResolvedValue(SESSION);
    m.getPool.mockReturnValue({ query: vi.fn() });
  });

  it("Make edits passes the template; an unknown one falls back to the default", async () => {
    const { previewAutoPick, queueAutoPick } = await import("@autopilot/media/src/auto-edit-store.js");
    vi.mocked(previewAutoPick).mockResolvedValue({ poolSize: 3, edits: [], reason: "Your newest day has 3 exercises." });
    vi.mocked(queueAutoPick).mockResolvedValue({ queued: [{ id: "j1" } as never], errors: [] });
    expect(await actions.previewAutoPickAction("gym-edit")).toEqual({ ok: true, poolSize: 3, edits: [], reason: "Your newest day has 3 exercises.", template: "gym-edit" });
    expect(previewAutoPick).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ template: "gym-edit" }));
    await actions.previewAutoPickAction("bogus");
    expect(vi.mocked(previewAutoPick).mock.calls[1]![1]).toMatchObject({ template: "day-breakdown" });
    expect(await actions.queueAutoPickAction("split-breakdown")).toEqual({ ok: true, ids: ["j1"], errors: [] });
    expect(vi.mocked(queueAutoPick).mock.calls[0]![1]).toMatchObject({ template: "split-breakdown" });
  });

  it("queueAutoPick with nothing queued returns the engine's reason", async () => {
    const { queueAutoPick } = await import("@autopilot/media/src/auto-edit-store.js");
    vi.mocked(queueAutoPick).mockResolvedValue({ queued: [], errors: [], reason: "No Yap or Trading takes are waiting." });
    expect(await actions.queueAutoPickAction("talking")).toEqual({ ok: true, ids: [], errors: ["No Yap or Trading takes are waiting."] });
  });

  it("Library 'Make an edit' with a template: gym templates use Workout clips, talking uses the picked take", async () => {
    m.queueAutoEdit.mockResolvedValue({ ok: true, id: "j1", existing: false });
    await actions.makeEditFromPicksForm(form({ mediaId: ID, template: "day-breakdown", videoType: "physique" }));
    expect(m.queueAutoEdit).toHaveBeenLastCalledWith(expect.anything(), { videoType: "workout", sourceIds: [ID], template: "day-breakdown", origin: "manual" });
    await actions.makeEditFromPicksForm(form({ mediaId: ID, template: "talking", videoType: "trading" }));
    expect(m.queueAutoEdit).toHaveBeenLastCalledWith(expect.anything(), { videoType: "trading", sourceIds: [ID], template: "talking", origin: "manual" });
  });
});
