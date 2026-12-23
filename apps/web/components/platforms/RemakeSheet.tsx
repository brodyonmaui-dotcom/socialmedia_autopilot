"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { remakeAction } from "../../app/platforms/remake-actions.js";
import { Button, ChipButton, InlineNotice, Sheet } from "../ui/index.js";
import { SayBox } from "../review/SayBox.js";

/** "Make a new try": tap or say what should be different, and it goes on Claude's list. */
export function RemakeSheet({ itemId, trial, chips }: { itemId: string; trial: boolean; chips: ReadonlyArray<{ id: string; label: string }> }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [words, setWords] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [talking, setTalking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const tap = (id: string) =>
    setPicked((cur) => {
      if (cur.includes(id)) return cur.filter((c) => c !== id);
      const other = id === "words" ? "no-words" : id === "no-words" ? "words" : null; // one or the other
      return [...cur.filter((c) => c !== other), id];
    });
  const send = () =>
    start(async () => {
      setError(null);
      const r = await remakeAction(itemId, { words, chips: picked }).catch(() => ({ ok: false as const, error: "Something went wrong. Nothing was sent. Try again." }));
      if (!r.ok) return setError(r.error);
      setOpen(false);
      router.push(`/review?note=${encodeURIComponent(r.note)}`);
    });

  return (
    <>
      <Button onClick={() => setOpen(true)}>{trial ? "Remake this trial" : "Remake this reel"}</Button>
      <Sheet
        open={open}
        onClose={() => setOpen(false)}
        title="What should be different?"
        footer={
          <>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button disabled={busy || talking} onClick={send} className="sm:min-w-32">
              {busy ? "Sending…" : "Send to Claude"}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          {error ? (
            <InlineNotice tone="danger" live>
              {error}
            </InlineNotice>
          ) : null}
          <div role="group" aria-label="What to change" className="flex flex-wrap gap-2">
            {chips.map((c) => (
              <ChipButton key={c.id} pressed={picked.includes(c.id)} onClick={() => tap(c.id)}>
                {c.label}
              </ChipButton>
            ))}
          </div>
          <SayBox label="In your own words" placeholder="For example: the slow song, and start on the hardest rep." helper="Optional. Leave it all empty and Claude decides from the numbers." value={words} onChange={setWords} onTalking={setTalking} live={open} />
          <p className="text-[13px]">Claude changes at least two things, so Instagram doesn&apos;t see it as a repeat. The new version waits in Review, then goes out as a trial reel.</p>
        </div>
      </Sheet>
    </>
  );
}
