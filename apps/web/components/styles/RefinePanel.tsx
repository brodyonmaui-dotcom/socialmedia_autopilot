"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import type { EditStyle, StyleChange, StyleType } from "@autopilot/media/src/style.js";
import { refineAction, saveProposedAction } from "../../app/styles/actions.js";
import { Button, InlineNotice, Textarea } from "../ui/index.js";
import { ChangeList } from "./ChangeList.js";

/** "Tell it what to change": type it in plain words, review what would change, then Save. Disabled when the server has no AI key. */
export function RefinePanel({ type, aiAvailable }: { type: StyleType; aiAvailable: boolean }) {
  const router = useRouter();
  const [text, setText] = useState("");
  const [proposal, setProposal] = useState<{ style: EditStyle; changes: StyleChange[] } | null>(null);
  const [note, setNote] = useState<{ tone: "info" | "warn" | "danger"; text: string } | null>(null);
  const [busy, start] = useTransition();

  const ask = () =>
    start(async () => {
      setNote(null);
      setProposal(null);
      const r = await refineAction(type, text);
      if (!r.ok) return setNote({ tone: "danger", text: r.error });
      if (!r.changed) return setNote({ tone: "warn", text: r.note ?? "Nothing needed to change for that." });
      setProposal({ style: r.style, changes: r.changes });
    });
  const save = () =>
    start(async () => {
      if (!proposal) return;
      const r = await saveProposedAction(type, JSON.stringify(proposal.style));
      if (!r.ok) return setNote({ tone: "danger", text: r.error });
      setProposal(null);
      setText("");
      setNote({ tone: "info", text: "Saved. New edits use the changed settings." });
      router.refresh();
    });

  return (
    <div className="flex flex-col gap-3">
      <Textarea
        label="What would you like different?"
        rows={3}
        maxLength={500}
        value={text}
        onChange={(e) => setText(e.target.value)}
        disabled={!aiAvailable}
        placeholder="Faster cuts, a bit shorter, quieter gym noise"
        helper={
          aiAvailable
            ? "Say it in your own words. You see what would change before anything is saved."
            : "Turned off: the server has no ANTHROPIC_API_KEY set, so it can't understand sentences. Use the settings above instead."
        }
      />
      <div>
        <Button variant="outline" onClick={ask} disabled={!aiAvailable || busy || !text.trim()}>
          {busy && !proposal ? "Thinking…" : "Show what would change"}
        </Button>
      </div>
      {proposal ? (
        <div className="flex flex-col gap-3 rounded-ds-sm border border-ds-line p-3">
          <ChangeList changes={proposal.changes} empty="" />
          <div className="flex flex-wrap gap-2">
            <Button onClick={save} disabled={busy}>
              {busy ? "Saving…" : "Save"}
            </Button>
            <Button variant="ghost" onClick={() => setProposal(null)} disabled={busy}>
              Not now
            </Button>
          </div>
        </div>
      ) : null}
      {note ? (
        <InlineNotice tone={note.tone} live>
          {note.text}
        </InlineNotice>
      ) : null}
    </div>
  );
}
