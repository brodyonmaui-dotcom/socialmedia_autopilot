"use client";

import { useState, useTransition } from "react";
import { Button, Icon } from "../ui/index.js";

export interface Undoable {
  text: string;
  /** Resolves to whether it worked; without it there's nothing to take back. */
  undo?: () => Promise<{ ok: boolean }>;
}

/** What just happened, with Undo. */
export function UndoNote({ note, onDone, onDismiss }: { note: Undoable; onDone: () => void; onDismiss?: () => void }) {
  const [busy, start] = useTransition();
  const [failed, setFailed] = useState(false);
  const undo = () =>
    start(async () => {
      const r = await note.undo!().catch(() => ({ ok: false }));
      if (r.ok) onDone();
      else setFailed(true);
    });
  return (
    <div role="status" className="pointer-events-auto flex min-h-14 items-center gap-2 rounded-ds-lg border border-ds-line-strong bg-ds-card px-4 py-2 shadow-ds-pop">
      <Icon name={failed ? "alert" : "check"} size={18} className={failed ? "shrink-0 text-ds-warn" : "shrink-0 text-ds-accent-fg"} />
      <p className="min-w-0 flex-1 text-[15px] text-ds-text">{failed ? "Couldn't undo. Look for it in the Library." : note.text}</p>
      {note.undo && !failed ? (
        <Button variant="outline" size="sm" disabled={busy} onClick={undo}>
          Undo
        </Button>
      ) : null}
      {onDismiss ? (
        <Button variant="icon" aria-label="Dismiss" onClick={onDismiss}>
          <Icon name="x" size={18} />
        </Button>
      ) : null}
    </div>
  );
}
