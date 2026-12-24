"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import type { DiscardChipId } from "@autopilot/media/src/feedback.js";
import { discardReviewAction } from "../../app/review/actions.js";
import { DISCARD_PLACEHOLDER, DISCARD_REASONS, toggleChip } from "../../lib/review/redo.js";
import { NO_ANSWER } from "../../lib/review/view.js";
import { Button, ChipButton, InlineNotice, Sheet } from "../ui/index.js";
import { SayBox } from "./SayBox.js";

/** Discard, and why: a tap on a reason, typed or spoken words, or nothing. The reason is what the next edits learn from. */
export function DiscardSheet({ mediaId, disabled }: { mediaId: string; disabled?: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [words, setWords] = useState("");
  const [chips, setChips] = useState<DiscardChipId[]>([]);
  const [talking, setTalking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, start] = useTransition();

  const discard = () =>
    start(async () => {
      setError(null);
      const r = await discardReviewAction(mediaId, { words, chips }).catch(() => ({ ok: false as const, error: NO_ANSWER }));
      if (!r.ok) return setError(r.error);
      setOpen(false);
      router.push(`/review?note=${encodeURIComponent(r.note)}`);
    });

  return (
    <>
      <Button variant="ghost" tone="danger" disabled={disabled} onClick={() => setOpen(true)}>
        Discard
      </Button>
      <Sheet
        open={open}
        onClose={() => setOpen(false)}
        title="Why are you discarding it?"
        footer={
          <>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button variant="solid" disabled={busy || talking} onClick={discard} className="sm:min-w-32">
              {busy ? "Working…" : "Discard"}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <div role="group" aria-label="Quick reasons" className="flex flex-wrap gap-2">
            {DISCARD_REASONS.map((c) => (
              <ChipButton key={c.id} pressed={chips.includes(c.id)} onClick={() => setChips((cur) => toggleChip(cur, c.id, DISCARD_REASONS))}>
                {c.label}
              </ChipButton>
            ))}
          </div>
          <SayBox label="In your words" placeholder={DISCARD_PLACEHOLDER} helper="Optional. Claude reads it before its next edits." value={words} onChange={setWords} onTalking={setTalking} live={open} />
          <p className="text-[13px]">The video goes to the archive (not deleted) and its clips can be used again.</p>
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
