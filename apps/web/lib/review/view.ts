/** Pure view logic for /review (F27 A2): labels, chips and small rules. No DB, no React. Tested in __tests__/view.test.ts. */
import type { AutoEditJob } from "@autopilot/media/src/auto-edit-store.js";

export type ReviewPlatform = "instagram" | "tiktok" | "youtube";
export const REVIEW_PLATFORMS: ReadonlyArray<{ id: ReviewPlatform; label: string }> = [
  { id: "instagram", label: "Instagram" },
  { id: "tiktok", label: "TikTok" },
  { id: "youtube", label: "YouTube" },
];

export const TIKTOK_INBOX_NOTE = "Goes to your TikTok inbox to add a sound.";
export const WRITE_CAPTION_NOTE = "Write a caption. Nothing is suggested for this type of video.";
/** What helps when a tap keeps failing (the app was updated since this page opened). Says how: the Home Screen app has no reload button. */
export const RELOAD_HINT = "If it keeps happening, reload the app: close it and open it again.";
/** A tap that got no answer. It may still have reached the server, so this never says that nothing changed. */
export const NO_ANSWER = `The app didn't answer, so this may not have gone through. Try again. ${RELOAD_HINT}`;
/** Polling cadence for queued/running edits. */
export const POLL_MS = 4000;

const TYPE_NAME: Record<string, string> = { workout: "Workout", physique: "Physique", trading: "Trading", yap: "Yap" };
export const typeName = (t: string | null | undefined): string => (t ? (TYPE_NAME[t] ?? "Video") : "Video");

/** "0:24" from seconds; "" when unknown. */
export function fmtLength(s: number | null | undefined): string {
  if (s == null || !Number.isFinite(s) || s <= 0) return "";
  const t = Math.round(s);
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
}

export type JobTone = "neutral" | "accent" | "warn" | "danger";
export interface JobChip {
  label: string;
  tone: JobTone;
  /** Still working: keep polling. */
  busy: boolean;
}

/** The chip for a queued / running / failed edit ("Waiting its turn", "Making it now", "Couldn't finish"). */
export function jobChip(job: Pick<AutoEditJob, "status" | "replaces"> & { origin?: string }): JobChip {
  const redo = job.replaces ? " (redo)" : "";
  if (job.status === "queued" && job.origin === "cloud-redo") return { label: "Waiting for Claude", tone: "neutral", busy: false };
  if (job.status === "queued") return { label: `Waiting its turn${redo}`, tone: "neutral", busy: true };
  if (job.status === "running") return { label: `Making it now${redo}`, tone: "accent", busy: true };
  if (job.status === "failed") return { label: `Couldn't finish${redo}`, tone: "danger", busy: false };
  return { label: "Done", tone: "accent", busy: false };
}

/** A Redo waiting for Claude's next session: nothing is being made right now, so it isn't counted or polled. */
const parked = (j: { status: string; origin?: string }) => j.status === "queued" && j.origin === "cloud-redo";

/** Short sentence for the "being made" strip: "Making 2 edits (1 waiting)". */
export function jobsSummary(jobs: ReadonlyArray<Pick<AutoEditJob, "status"> & { origin?: string }>): string | null {
  const busy = jobs.filter((j) => !parked(j)).filter((j) => j.status === "queued" || j.status === "running");
  if (busy.length === 0) return null;
  const running = busy.filter((j) => j.status === "running").length;
  const waiting = busy.length - running;
  const n = busy.length === 1 ? "1 edit" : `${busy.length} edits`;
  return waiting > 0 && running > 0 ? `Making ${n} (${waiting} waiting)` : running > 0 ? `Making ${n}` : `${n === "1 edit" ? "1 edit is" : `${busy.length} edits are`} waiting for the worker`;
}

export const hasBusy = (jobs: ReadonlyArray<Pick<AutoEditJob, "status"> & { origin?: string }>): boolean => jobs.some((j) => !parked(j) && (j.status === "queued" || j.status === "running"));

/** True when a poll shows something finished that wasn't before (so the page should refresh). */
export function pollShouldRefresh(prevIds: ReadonlySet<string>, now: ReadonlyArray<Pick<AutoEditJob, "id" | "status">>): boolean {
  return now.some((j) => prevIds.has(j.id) && (j.status === "done" || j.status === "failed"));
}

/** Plain-words "Approve & schedule" result, e.g. "Scheduled 3 posts". Kept thin: the heavy text is scheduleNote. */
export function approvedLine(scheduled: number): string {
  return scheduled === 1 ? "Scheduled 1 post" : `Scheduled ${scheduled} posts`;
}

export const toggleIn = (list: readonly ReviewPlatform[], p: ReviewPlatform, on: boolean): ReviewPlatform[] =>
  REVIEW_PLATFORMS.map((x) => x.id).filter((id) => (id === p ? on : list.includes(id)));

export type JudgeTone = "ok" | "warn";
/** The judge chip from lint issues on the caption (errors and warnings in plain words). Empty caption = needs one. */
export function judgeChip(caption: string, issues: ReadonlyArray<{ severity: "error" | "warn"; message: string }>): { label: string; tone: JudgeTone } {
  if (!caption.trim()) return { label: "Needs a caption", tone: "warn" };
  const errors = issues.filter((i) => i.severity === "error");
  if (errors.length) return { label: `Fix before posting: ${errors[0]!.message}`, tone: "warn" };
  const warns = issues.filter((i) => i.severity === "warn");
  if (warns.length) return { label: warns.length === 1 ? warns[0]!.message : `${warns.length} notes on the caption`, tone: "warn" };
  return { label: "Caption looks fine", tone: "ok" };
}

/** Parses the textarea / hidden fields of the approve form. Pure. */
export function parseApproveInput(fd: { get(k: string): unknown; getAll(k: string): unknown[] }): { mediaId: string; platforms: ReviewPlatform[]; caption: string; title: string; trial: boolean | null } {
  const trial = fd.get("trial");
  const ok = new Set<string>(REVIEW_PLATFORMS.map((p) => p.id));
  const platforms = [...new Set(fd.getAll("platform").map(String).filter((p) => ok.has(p)))] as ReviewPlatform[];
  return {
    mediaId: String(fd.get("mediaId") ?? ""),
    platforms,
    caption: String(fd.get("caption") ?? "").slice(0, 2200),
    title: String(fd.get("title") ?? "").slice(0, 100),
    trial: trial === "on" ? true : trial === "off" ? false : null,
  };
}

/** A saved video's name: "Rows until the lights went out" → "rows-until-the-lights-went-out.mp4". */
export const videoFileName = (title: string): string => `${title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").slice(0, 60).replace(/^-+|-+$/g, "") || "video"}.mp4`;
