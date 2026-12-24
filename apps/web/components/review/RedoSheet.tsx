"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import type { FeedbackChipId } from "@autopilot/media/src/auto-edit-store.js";
import { redoWithFeedbackAction } from "../../app/review/actions.js";
import { REDO_CHIPS, REDO_PLACEHOLDER, toggleChip } from "../../lib/review/redo.js";
import { NO_ANSWER } from "../../lib/review/view.js";
import { Button, ChipButton, InlineNotice, Sheet, Toggle } from "../ui/index.js";
import { SayBox } from "./SayBox.js";

/**
 * F31 "Redo": a sheet asking what should be different (words, typed or spoken; quick chips; Remember), then queues a new version with
 * that feedback. Nothing is approved or scheduled: the old one moves to "Waiting for Claude" until the new edit lands in Review.
 */
export function RedoSheet({ mediaId, disabled, className }: { mediaId: string; disabled?: boolean; className?: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [chips, setChips] = useState<FeedbackChipId[]>([]);
  const [remember, setRemember] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [talking, setTalking] = useState(false);
  const [busy, start] = useTransition();

  const submit = () =>
    start(async () => {
      setError(null);
      const r = await redoWithFeedbackAction(mediaId, { feedback: text, chips, remember }).catch(() => ({ ok: false as const, error: NO_ANSWER }));
      if (!r.ok) return setError(r.error);
      setOpen(false);
      // The card moves to the waiting group at the top of the page, so that's where the note goes too.
      router.push(`/review?note=${encodeURIComponent(r.note)}`);
    });

  return (
    <>
      <Button variant="outline" disabled={disabled} onClick={() => setOpen(true)} className={className}>
        Redo
      </Button>
      <Sheet
        open={open}
        onClose={() => setOpen(false)}
        title="What should be different?"
        footer={
          <>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button variant="solid" disabled={busy || talking} onClick={submit} className="sm:min-w-32">
              {busy ? "Starting…" : "Redo"}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <SayBox label="Tell the editor" placeholder={REDO_PLACEHOLDER} helper="Optional. Plain words are fine; never name a place." value={text} onChange={setText} onTalking={setTalking} live={open} />
          <div role="group" aria-label="Quick fixes" className="flex flex-wrap gap-2">
            {REDO_CHIPS.map((c) => (
              <ChipButton key={c.id} pressed={chips.includes(c.id)} onClick={() => setChips((cur) => toggleChip(cur, c.id, REDO_CHIPS))}>
                {c.label}
              </ChipButton>
            ))}
          </div>
          <Toggle
            label="Remember this for future edits"
            checked={remember}
            onChange={setRemember}
            description={remember ? "Later edits of this type follow it too. You can undo it in Edit styles." : "Only this new version changes."}
          />
          <p className="text-[13px]">Same clips, a fresh cut. The new version waits here in Review; nothing is posted.</p>
          {error ? (
            <InlineNotice tone="danger" live>
              {error}
            </InlineNotice>
          ) : null}
        </div>
      </Sheet>
    </>
  );
}
