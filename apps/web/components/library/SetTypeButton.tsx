"use client";

import { useState, useTransition } from "react";
import type { VideoType } from "@autopilot/core";
import { restoreTypesAction, setTypeBulkAction, type TypeBulkResult } from "../../app/library/sort-actions.js";
import { AUTO_EDIT_TYPE_HINT, TYPE_MENU, typeDoneText } from "../../lib/library/type-bulk.js";
import { Button, Icon, InlineNotice, Sheet } from "../ui/index.js";

export type TypeApplied = { type: VideoType | ""; changed: number; ids: string[]; previous: Array<{ mediaId: string; type: VideoType | null }> };

/** "Set type…": a sheet with Workout · Physique · Yap · Trading · Clear, applied to every selected clip. Reports back for Undo. */
export function SetTypeButton({ ids, size = "sm", onApplied }: { ids: string[]; size?: "sm" | "md"; onApplied: (a: TypeApplied) => void }) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const apply = (type: VideoType | "") =>
    start(async () => {
      setError(null);
      const r: TypeBulkResult = await setTypeBulkAction(ids, type).catch(() => ({ ok: false as const, reason: "Something went wrong. Nothing was changed." }));
      if (!r.ok) return setError(r.reason);
      setOpen(false);
      onApplied({ type, changed: r.changed, ids, previous: r.previous });
    });
  return (
    <>
      <Button variant="outline" size={size} disabled={ids.length === 0} onClick={() => setOpen(true)}>
        Set type…
      </Button>
      <Sheet open={open} onClose={() => setOpen(false)} title={`Set the type of ${ids.length === 1 ? "1 clip" : `${ids.length} clips`}`}>
        <div className="flex flex-col gap-2">
          <ul aria-label="Video type" className="flex flex-col gap-2">
            {TYPE_MENU.map((t) => (
              <li key={t.value || "clear"}>
                <Button variant="outline" block disabled={busy} onClick={() => apply(t.value)} className="justify-start">
                  {t.value === "" ? <Icon name="x" size={16} /> : null}
                  {t.label}
                </Button>
              </li>
            ))}
          </ul>
          <p className="text-[13px]">The type only labels the clips (and picks their captions). Nothing is filed, scheduled or posted. {AUTO_EDIT_TYPE_HINT}.</p>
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

/** The result line with Undo (sits in the sticky bar area). */
export function TypeNote({ note, onDone, onDismiss }: { note: TypeApplied; onDone: (undone: boolean) => void; onDismiss: () => void }) {
  const [busy, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const undo = () =>
    start(async () => {
      const r = await restoreTypesAction(note.previous).catch(() => null);
      if (!r || !r.ok) return setError(r && !r.ok ? r.reason : "Couldn't undo. Try again.");
      onDone(true);
    });
  return (
    <div role="status" className="pointer-events-auto flex min-h-14 flex-wrap items-center gap-x-3 gap-y-1 rounded-ds-lg border border-ds-line-strong bg-ds-card px-4 py-2 shadow-ds-pop">
      <Icon name="check" size={18} className="shrink-0 text-ds-accent-fg" />
      <p className="min-w-0 flex-1 basis-40 text-[15px] text-ds-text">{error ?? typeDoneText(note.changed, note.type)}</p>
      {note.changed > 0 && !error ? (
        <Button variant="outline" size="sm" disabled={busy} onClick={undo}>
          Undo
        </Button>
      ) : null}
      <Button variant="icon" aria-label="Dismiss" onClick={onDismiss}>
        <Icon name="x" size={18} />
      </Button>
    </div>
  );
}
