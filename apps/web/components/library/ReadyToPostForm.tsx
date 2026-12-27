"use client";

import { unstable_rethrow } from "next/navigation";
import { useState, useTransition, type FormEvent } from "react";
import { previewAddToCalendarAction } from "../../app/library/actions.js";
import { approveAndScheduleAction } from "../../app/library/ready-actions.js";
import type { PlanLine, PlanSkip } from "../../lib/library/add-to-calendar.js";
import type { ReadyClip } from "../../lib/library/ready-to-post.js";
import { Button, Checkbox, Dialog, EmptyState, Icon, InlineNotice, Input, PlatformLogo, Textarea } from "../ui/index.js";
import { ClipVideo } from "./ClipVideo.js";

const PLATFORMS = [
  { id: "instagram", label: "Instagram" },
  { id: "youtube", label: "YouTube" },
  { id: "tiktok", label: "TikTok" },
] as const;

const SKIP_WHY: Record<PlanSkip["reason"], string> = { duplicate: "already scheduled", "no-slot": "no open time", unavailable: "clip not available", locked: "already posted or archived" };

function fmtDuration(s: number | null): string | null {
  if (s == null) return null;
  const t = Math.round(s);
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
}

const toggle = (set: Set<string>, id: string, on: boolean) => {
  const next = new Set(set);
  if (on) next.add(id);
  else next.delete(id);
  return next;
};

/** The list with what the last tap did; the note outlives the clips, which leave the list once they're on the calendar. */
export function ReadyToPostForm({ clips }: { clips: ReadyClip[] }) {
  const [note, setNote] = useState<string | null>(null);
  if (clips.length > 0) return <ClipsForm clips={clips} note={note} setNote={setNote} />;
  return (
    <div className="flex flex-col gap-3 lg:gap-4">
      <DoneNote note={note} />
      <div className="rounded-ds-lg border border-ds-line bg-ds-card">
        <EmptyState icon="film" title="Nothing waiting" body="Clips you upload show up here once they're processed, until they're on the calendar." />
      </div>
    </div>
  );
}

const DoneNote = ({ note }: { note: string | null }) =>
  note ? (
    <InlineNotice live href="/calendar" linkLabel="Open the calendar" className="w-full">
      {note}
    </InlineNotice>
  ) : null;

/**
 * Ready-to-post form: caption + YouTube title per clip, one platform row for the whole selection. "Approve & schedule"
 * opens a confirm listing every post, platform and time (from the calendar's own slot planner); only its button submits.
 * It sends itself instead of using the form's `action`, after which React empties the fields: a refusal keeps his captions.
 */
function ClipsForm({ clips, note, setNote }: { clips: ReadyClip[]; note: string | null; setNote: (n: string | null) => void }) {
  const [picked, setPicked] = useState<Set<string>>(() => new Set(clips.map((c) => c.mediaId)));
  const [platforms, setPlatforms] = useState<Set<string>>(() => new Set(PLATFORMS.map((p) => p.id)));
  const [open, setOpen] = useState(false);
  const [lines, setLines] = useState<PlanLine[]>([]);
  const [skipped, setSkipped] = useState<PlanSkip[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, start] = useTransition();
  const [sending, send] = useTransition();

  const ids = clips.filter((c) => picked.has(c.mediaId)).map((c) => c.mediaId);
  const chosen = PLATFORMS.filter((p) => platforms.has(p.id)).map((p) => p.id);
  const ready = ids.length > 0 && chosen.length > 0;

  const preview = () =>
    start(async () => {
      setError(null);
      const res = await previewAddToCalendarAction(ids, chosen).catch(() => ({ ok: false as const }));
      if (!res.ok) {
        setError("Couldn't work out the times. Try again.");
        return;
      }
      setLines(res.plan.lines);
      setSkipped(res.plan.skipped);
      setOpen(true);
    });

  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (sending) return;
    const fd = new FormData(e.currentTarget);
    // Only the confirm's button says "approve"; anything else saves drafts.
    fd.set("intent", (e.nativeEvent as SubmitEvent).submitter?.getAttribute("value") === "approve" ? "approve" : "draft");
    send(async () => {
      setError(null);
      setNote(null);
      try {
        const res = await approveAndScheduleAction(fd);
        if (!res.ok) return setError(res.error);
        setNote(res.note);
        setOpen(false);
      } catch (err) {
        unstable_rethrow(err);
        // Unknown, not failed: it may have gone through.
        setError("No answer from the server. Check the calendar before trying again.");
      }
    });
  };
  const errorNote = error ? (
    <InlineNotice tone="danger" live className="w-full">
      {error}
    </InlineNotice>
  ) : null;

  return (
    <form onSubmit={submit} className="flex flex-col gap-3 lg:gap-4">
      <fieldset className="flex flex-wrap items-center gap-x-5 gap-y-1 rounded-ds-lg border border-ds-line bg-ds-card px-4 py-1 lg:px-5">
        <legend className="sr-only">Post to</legend>
        <span className="ds-caps text-ds-muted" aria-hidden>
          Post to
        </span>
        {PLATFORMS.map((p) => (
          <Checkbox
            key={p.id}
            name="platform"
            value={p.id}
            checked={platforms.has(p.id)}
            onChange={(e) => setPlatforms((s) => toggle(s, p.id, e.target.checked))}
            label={
              <span className="inline-flex items-center gap-2">
                <PlatformLogo platform={p.id} size={16} /> {p.label}
              </span>
            }
          />
        ))}
      </fieldset>

      <ul aria-label="Clips ready to post" className="flex flex-col gap-3 lg:gap-4">
        {clips.map((c) => {
          const on = picked.has(c.mediaId);
          const len = fmtDuration(c.durationS);
          return (
            <li key={c.mediaId} className="rounded-ds-lg border border-ds-line bg-ds-card p-4 lg:p-5">
              <div className="flex gap-4">
                <div className="shrink-0">
                  <ClipVideo mediaId={c.mediaId} hasPoster={c.hasPoster} label={c.label} duration={len} />
                </div>
                <div className="flex min-w-0 flex-1 flex-col gap-3">
                  <div className="flex flex-wrap items-start justify-between gap-x-3 sm:flex-nowrap">
                    <div className="min-w-0 basis-full sm:basis-auto">
                      <p className="truncate text-[15px] font-semibold text-ds-text">{c.label}</p>
                      <p className="text-[13px] text-ds-muted">
                        {c.folder ? `Folder ${c.folder}` : "No folder"}
                        {len ? <span className="ds-num"> · {len}</span> : null}
                      </p>
                    </div>
                    <Checkbox name="mediaId" value={c.mediaId} checked={on} onChange={(e) => setPicked((s) => toggle(s, c.mediaId, e.target.checked))} label="Schedule" className="shrink-0" />
                  </div>
                  <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,320px)]">
                    <Textarea
                      label="Caption"
                      name={`caption:${c.mediaId}`}
                      rows={4}
                      maxLength={2200}
                      defaultValue={c.suggestion}
                      helper="A suggestion to start from. Edit freely: no places, at most 5 hashtags."
                    />
                    <Input label="YouTube title" name={`title:${c.mediaId}`} maxLength={100} autoComplete="off" helper="Leave empty and YouTube stays a draft." />
                  </div>
                </div>
              </div>
            </li>
          );
        })}
      </ul>

      <div className="sticky bottom-[calc(var(--ds-tabbar-h)+0.5rem)] z-10 flex flex-wrap items-center gap-2 rounded-ds-lg border border-ds-line bg-ds-card px-4 py-3 lg:static lg:px-5">
        {open ? null : (errorNote ?? <DoneNote note={note} />)}
        <p className="mr-auto text-[14px] text-ds-muted">
          <span className="ds-num font-semibold text-ds-text">{ids.length}</span> of <span className="ds-num">{clips.length}</span> selected
        </p>
        <Button type="submit" variant="outline" value="draft" disabled={!ready || sending}>
          {sending && !open ? "Saving…" : "Save as drafts"}
        </Button>
        <Button variant="solid" disabled={!ready || loading || sending} onClick={preview}>
          {loading ? "Checking times…" : "Approve & schedule"}
        </Button>
      </div>

      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title="Schedule these posts?"
        size="lg"
        footer={
          <div className="flex w-full flex-wrap justify-end gap-2">
            {errorNote}
            <Button variant="outline" onClick={() => setOpen(false)}>
              Back
            </Button>
            <Button type="submit" variant="solid" value="approve" disabled={lines.length === 0 || sending}>
              {sending ? "Scheduling…" : `Approve & schedule ${lines.length || ""}`}
            </Button>
          </div>
        }
      >
        <div className="flex flex-col gap-3">
          <p className="flex items-center gap-2 text-[14px] font-semibold text-ds-text">
            <Icon name="clock" size={16} className="shrink-0" />
            These will post automatically at these times.
          </p>
          {lines.length > 0 ? (
            <ul className="max-h-[50vh] divide-y divide-ds-line overflow-y-auto rounded-ds-sm border border-ds-line">
              {lines.map((l) => (
                <li key={`${l.mediaId}-${l.platform}`} className="flex items-center gap-3 px-3 py-2 text-[14px]">
                  <PlatformLogo platform={l.platform} size={16} />
                  <span className="min-w-0 flex-1 truncate text-ds-text">{l.label}</span>
                  <span className="ds-num shrink-0 text-ds-muted">{l.when}</span>
                </li>
              ))}
            </ul>
          ) : (
            <InlineNotice tone="warn">Nothing can be scheduled right now.</InlineNotice>
          )}
          {skipped.length > 0 ? (
            <p className="text-[13px] text-ds-muted">
              Left out: {skipped.map((s) => `${s.label}${s.platform ? ` on ${s.platform}` : ""} (${SKIP_WHY[s.reason]})`).join(", ")}.
            </p>
          ) : null}
          <p className="text-[13px] text-ds-muted">A post without a caption stays a draft. You can edit any of them in the calendar.</p>
        </div>
      </Dialog>
    </form>
  );
}
