"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import type { CloudNote } from "@autopilot/media/src/cloud-edits.js";
import { removeClaudeNoteAction } from "../../app/styles/actions.js";
import { Button, InlineNotice } from "../ui/index.js";

/** What the creator told Claude to remember (Redo with Remember on). Claude reads all of it before every edit. */
export function ClaudeNotes({ notes }: { notes: CloudNote[] }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const remove = (id: string) =>
    start(async () => {
      setError(null);
      const r = await removeClaudeNoteAction(id).catch(() => ({ ok: false as const, error: "Something went wrong. Nothing was changed." }));
      if (!r.ok) setError(r.error);
      router.refresh();
    });
  if (!notes.length) return <p className="text-[14px] text-ds-muted">Nothing yet. Tap Redo on one of Claude&apos;s videos, say what to change, and it shows up here.</p>;
  return (
    <div className="flex flex-col gap-3">
      <ul aria-label="Notes for Claude" className="flex flex-col divide-y divide-ds-line border-y border-ds-line">
        {[...notes].reverse().map((n) => (
          <li key={n.id} className="flex items-start gap-3 py-2.5">
            <p className="min-w-0 flex-1 text-[14px] leading-snug text-ds-text">{n.text}</p>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => remove(n.id)} aria-label={`Remove: ${n.text}`}>
              Remove
            </Button>
          </li>
        ))}
      </ul>
      {error ? (
        <InlineNotice tone="danger" live>
          {error}
        </InlineNotice>
      ) : null}
    </div>
  );
}
