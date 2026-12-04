"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import type { AutoEditDaily } from "@autopilot/media/src/template-settings.js";
import { saveDailyAction } from "../../app/styles/actions.js";
import { DAILY_TOGGLES } from "../../lib/styles/templates.js";
import { Button, Toggle } from "../ui/index.js";
import { SaveNote, type SaveMsg } from "./SaveNote.js";

/** "What gets made every day": the switches for the 3:30 AM top-up. Nothing is posted; every edit waits in Review. */
export function DailyForm({ daily }: { daily: AutoEditDaily }) {
  const router = useRouter();
  const [draft, setDraft] = useState(daily);
  const [msg, setMsg] = useState<SaveMsg>(null);
  const [busy, start] = useTransition();
  const save = () =>
    start(async () => {
      setMsg(null);
      const r = await saveDailyAction(draft);
      if (r.ok) {
        setMsg({ tone: "info", text: "Saved. Tonight's top-up follows this." });
        router.refresh();
      } else setMsg({ tone: "danger", text: r.error });
    });
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        {DAILY_TOGGLES.map((t) => (
          <Toggle key={t.key} label={t.label} description={t.description} checked={draft[t.key]} onChange={(on) => setDraft((d) => ({ ...d, [t.key]: on }))} />
        ))}
      </div>
      <p className="ds-helper">Only runs when the number of edits waiting in Review (below) is above 0. Edits never post on their own.</p>
      <div className="flex flex-col items-start gap-3">
        <Button variant="outline" onClick={save} disabled={busy}>
          {busy ? "Saving…" : "Save daily edits"}
        </Button>
        <SaveNote msg={msg} />
      </div>
    </div>
  );
}
