"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import type { FeedbackChipId } from "@autopilot/media/src/auto-edit-store.js";
import { redoWithFeedbackAction } from "../../app/review/actions.js";
import { addSpoken } from "../../lib/dictation/wav.js";
import { charCount, REDO_CHIPS, REDO_MAX_CHARS, REDO_PLACEHOLDER, toggleChip } from "../../lib/review/redo.js";
import { Button, ChipButton, InlineNotice, Sheet, Textarea, Toggle } from "../ui/index.js";
import { DictateButton } from "./DictateButton.js";

/**
 * F31 "Redo": a sheet asking what should be different (words, typed or spoken; quick chips; Remember), then queues a new version with
 * that feedback. Nothing is approved or scheduled: the new edit lands in Review, the old one stays until it's ready.
 */
export function RedoSheet({ mediaId, disabled, onDone, className }: { mediaId: string; disabled?: boolean; onDone: (note: string) => void; className?: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [chips, setChips] = useState<FeedbackChipId[]>([]);
  const [remember, setRemember] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [talking, setTalking] = useState(false);
  const [busy, start] = useTransition();
  const count = charCount(text);

  const spoken = (words: string) =>
    setText((cur) => {
      const r = addSpoken(cur, words, REDO_MAX_CHARS);
      if (r.cut) setError("That was more than fits, so the end was left off. Check the last words.");
      return r.text;
    });

  const submit = () =>
    start(async () => {
      setError(null);
      const r = await redoWithFeedbackAction(mediaId, { feedback: text, chips, remember }).catch(() => ({ ok: false as const, error: "Something went wrong. Nothing was changed." }));
      if (!r.ok) return setError(r.error);
      setOpen(false);
      setText("");
      setChips([]);
      onDone(r.note);
      router.refresh();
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
          <Textarea
            label="Tell the editor"
            rows={text.length > 160 ? 7 : 3}
            maxLength={REDO_MAX_CHARS}
            placeholder={REDO_PLACEHOLDER}
            value={text}
            onChange={(e) => setText(e.target.value)}
            helper={`${count ? `${count} · ` : ""}Optional. Plain words are fine; never name a place.`}
          />
          {open ? <DictateButton onText={spoken} onBusy={setTalking} /> : null}
          <div role="group" aria-label="Quick fixes" className="flex flex-wrap gap-2">
            {REDO_CHIPS.map((c) => (
              <ChipButton key={c.id} pressed={chips.includes(c.id)} onClick={() => setChips((cur) => toggleChip(cur, c.id))}>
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
