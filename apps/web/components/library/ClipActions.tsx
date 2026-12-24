"use client";

import { useState, useTransition } from "react";
import { archiveClipsAction, rawTakeAction, readyAgainAction, unarchiveClipsAction } from "../../app/library/clip-actions.js";
import { fileAwayAction, unfileAction } from "../../app/library/sort-actions.js";
import { AskForm } from "../review/AskForm.js";
import { Button, cx, FOCUS, InlineNotice } from "../ui/index.js";
import { UndoNote, type Undoable } from "./UndoNote.js";

/** "Make an edit with this": the style, what he wants (typed or spoken), Send. Closed until he taps it. */
export function MakeEditSection({ mediaId, ready }: { mediaId: string; ready: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="rounded-ds-md border border-ds-line" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className={cx("flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 px-3 text-[15px] font-semibold text-ds-text [&::-webkit-details-marker]:hidden", FOCUS)}>
        <span>Make an edit with this…</span>
        <span className="ds-helper font-normal">Claude makes it</span>
      </summary>
      <div className="border-t border-ds-line p-3">
        <AskForm clipIds={[mediaId]} live={open} helper={ready ? "It goes on Claude's list, and the clip moves from Ready to Raw takes so it doesn't post as it is." : "It goes on Claude's list. The video waits in Review for you."} />
      </div>
    </details>
  );
}

/** Raw takes back to where they were: Ready, and from there to not sorted for the ones that were. */
export async function undoRawTake(ids: string[], unsorted: string[]): Promise<{ ok: boolean }> {
  const r = await readyAgainAction(ids);
  return r.ok && unsorted.length ? unfileAction(unsorted) : r;
}

/** Where the clip belongs, with a way back: Archive, Raw take, Ready. */
export function ClipFate({ mediaId, lifecycle, role, made = false }: { mediaId: string; lifecycle: string; role: "raw" | "final"; made?: boolean }) {
  const [note, setNote] = useState<Undoable | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const ids = [mediaId];
  const run = (fn: () => Promise<{ ok: true; note: Undoable } | { ok: false; error: string }>) =>
    start(async () => {
      setError(null);
      setNote(null);
      const r = await fn().catch(() => ({ ok: false as const, error: "Something went wrong. Nothing was changed. Try again." }));
      if (!r.ok) return setError(r.error);
      setNote(r.note); // the action's answer brings the page as it is now: no second load
    });
  const archive = () =>
    run(async () => {
      const r = await archiveClipsAction(ids);
      return r.ok ? { ok: true, note: { text: "Archived. It won't be posted or cut from.", undo: () => unarchiveClipsAction(r.was) } } : r;
    });
  const raw = () =>
    run(async () => {
      const r = await rawTakeAction(ids);
      return r.ok ? { ok: true, note: { text: "Moved to Raw takes.", undo: () => undoRawTake(ids, lifecycle === "ready" ? [] : ids) } } : r;
    });
  const ready = () =>
    run(async () => {
      if (role === "raw") {
        const r = await readyAgainAction(ids);
        return r.ok ? { ok: true, note: { text: "It's in Ready now.", undo: () => rawTakeAction(ids) } } : r;
      }
      const r = await fileAwayAction(ids, "ready");
      if (!r.ok) return { ok: false, error: r.reason };
      return r.changed ? { ok: true, note: { text: "It's in Ready now.", undo: () => unfileAction(ids) } } : { ok: false, error: r.refused[0]?.reason ?? "Nothing changed." };
    });
  const back = () =>
    run(async () => {
      const r = await unfileAction(ids);
      if (!r.ok) return { ok: false, error: r.reason };
      return { ok: true, note: { text: "It's back in your library, not sorted." } };
    });

  const open = lifecycle === "new" || lifecycle === "ready";
  if (!open && lifecycle !== "archived" && !note) return null;
  return (
    <div className="flex flex-col gap-3">
      {note ? (
        <UndoNote
          note={note}
          onDone={() => setNote(null)}
        />
      ) : null}
      <div className="flex flex-wrap gap-2">
        {open ? (
          <Button variant="outline" disabled={busy} onClick={archive}>
            Archive: not worth posting
          </Button>
        ) : null}
        {open && role === "final" && !made ? (
          <Button variant="outline" disabled={busy} onClick={raw}>
            Only a raw take
          </Button>
        ) : null}
        {open && (role === "raw" || lifecycle === "new") ? (
          <Button variant="outline" disabled={busy} onClick={ready}>
            It&rsquo;s finished: Ready
          </Button>
        ) : null}
        {lifecycle === "archived" ? (
          <Button variant="outline" disabled={busy} onClick={back}>
            Bring it back
          </Button>
        ) : null}
      </div>
      {error ? (
        <InlineNotice tone="danger" live>
          {error}
        </InlineNotice>
      ) : null}
    </div>
  );
}
