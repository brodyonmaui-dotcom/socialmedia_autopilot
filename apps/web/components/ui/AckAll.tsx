"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Button } from "./Button.js";

export type AckAllAction = (input: { before: string; kind?: string }) => Promise<{ ok: true; count: number } | { ok: false; reason: string }>;

/** One tap clears every open notice raised up to `before`. Nothing is deleted (they stay under Acknowledged), so no confirm. */
export function AckAll({ count, before, kind, action }: { count: number; before: string; kind?: string; action: AckAllAction }) {
  const router = useRouter();
  const [busy, start] = useTransition();
  const [failed, setFailed] = useState(false);
  if (count < 1) return null;
  const run = () =>
    start(async () => {
      const r = await action({ before, ...(kind ? { kind } : {}) }).catch(() => ({ ok: false as const }));
      setFailed(!r.ok);
      if (r.ok) router.refresh();
    });
  return (
    <div className="flex flex-col items-stretch gap-1">
      <Button variant="outline" size="sm" disabled={busy} onClick={run}>
        {busy ? "Clearing…" : count === 1 ? "Acknowledge" : `Acknowledge all ${count}`}
      </Button>
      {failed ? (
        <p role="alert" className="text-[13px] text-ds-danger">
          That didn&rsquo;t work. Reload the page and try again.
        </p>
      ) : null}
    </div>
  );
}
