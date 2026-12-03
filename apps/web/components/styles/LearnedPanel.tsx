"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import type { RuleSentence } from "@autopilot/media/src/auto-edit-store.js";
import type { StyleType } from "@autopilot/media/src/style.js";
import { removeLearnedAction, resetLearnedAction } from "../../app/styles/actions.js";
import { Button, ConfirmSheet, InlineNotice } from "../ui/index.js";

/**
 * F31 "What the editor has learned": the rules Redo feedback taught it (plain sentences) and the creator's notes.
 * Each can be removed; "Reset what it learned" forgets all of them. The style settings above stay as they are.
 */
export function LearnedPanel({ type, learned }: { type: StyleType; learned: RuleSentence[] }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const remove = (key: string) =>
    start(async () => {
      setError(null);
      const r = await removeLearnedAction(type, key).catch(() => ({ ok: false as const, error: "Something went wrong. Nothing was changed." }));
      if (!r.ok) setError(r.error);
      router.refresh();
    });

  if (!learned.length)
    return <p className="text-[14px] text-ds-muted">Nothing yet. When you tap Redo in Review and say what to change with Remember on, it shows up here.</p>;

  return (
    <div className="flex flex-col gap-3">
      <ul aria-label="Learned rules and notes" className="flex flex-col divide-y divide-ds-line border-y border-ds-line">
        {learned.map((l) => (
          <li key={l.key} className="flex items-start gap-3 py-2.5">
            <p className="min-w-0 flex-1 text-[14px] leading-snug text-ds-text">{l.text}</p>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => remove(l.key)} aria-label={`Remove: ${l.text}`}>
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
      <div>
        <ConfirmSheet
          triggerLabel="Reset what it learned"
          triggerVariant="ghost"
          triggerTone="danger"
          title="Forget everything it learned?"
          confirmLabel="Reset"
          body="The rules and notes above are removed for this video type. Your style settings stay as they are; edits already made don't change."
          onConfirm={async () => {
            const r = await resetLearnedAction(type).catch(() => ({ ok: false as const, error: "Something went wrong. Nothing was changed." }));
            if (!r.ok) setError(r.error);
            router.refresh();
          }}
        />
      </div>
    </div>
  );
}
