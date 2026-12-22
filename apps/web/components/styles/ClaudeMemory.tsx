"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import type { CloudNote, CloudRule, RuleScope } from "@autopilot/media/src/cloud-memory.js";
import { forgetClaudeAction, tellClaudeAction } from "../../app/styles/actions.js";
import { ruleGroups, noteSource, unsortedLine } from "../../lib/styles/memory.js";
import { SayBox } from "../review/SayBox.js";
import { Button, cx, FOCUS, Icon, InlineNotice, Sheet } from "../ui/index.js";

/**
 * "What Claude remembers": the short rules Claude made of the creator's feedback, each with Remove. The creator's own
 * words stay folded away until Claude has sorted them. `scope`: the tab's kind of video.
 */
export function ClaudeMemory({ rules, notes, scope, type }: { rules: CloudRule[]; notes: CloudNote[]; scope: Exclude<RuleScope, "all">; type: string }) {
  const router = useRouter();
  const [showNotes, setShowNotes] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const forget = (kind: "rule" | "note", id: string) =>
    start(async () => {
      setError(null);
      const r = await forgetClaudeAction(kind, id).catch(() => ({ ok: false as const, error: "Something went wrong. Nothing was changed." }));
      if (!r.ok) setError(r.error);
      router.refresh();
    });
  const groups = ruleGroups(rules, scope);
  const row = (key: string, kind: "rule" | "note", id: string, text: string, source?: string) => (
    <li key={key} className="flex items-start gap-3 py-2.5">
      <div className="min-w-0 flex-1">
        {source ? <p className="mb-0.5 text-[13px] text-ds-muted">{source}</p> : null}
        <p className="whitespace-pre-line text-[14px] leading-snug text-ds-text">{text}</p>
      </div>
      <Button variant="ghost" size="sm" disabled={busy} onClick={() => forget(kind, id)} aria-label={`Remove: ${text.slice(0, 80)}`}>
        Remove
      </Button>
    </li>
  );
  return (
    <div className="flex flex-col gap-4">
      {groups.map((g) => (
        <div key={g.label}>
          <h3 className="ds-label mb-1 text-ds-muted">{g.label}</h3>
          <ul aria-label={`Rules: ${g.label}`} className="flex flex-col divide-y divide-ds-line border-y border-ds-line">
            {g.rules.map((r) => row(r.id, "rule", r.id, r.text))}
          </ul>
        </div>
      ))}
      {groups.length === 0 && notes.length === 0 ? <p className="text-[14px] text-ds-muted">Nothing yet. Say what to change when you tap Redo or Discard in Review, and it shows up here as short rules.</p> : null}
      {notes.length ? (
        <div>
          <button type="button" aria-expanded={showNotes} onClick={() => setShowNotes(!showNotes)} className={cx("-mx-2 flex min-h-11 w-[calc(100%+1rem)] items-center gap-2 rounded-ds-sm px-2 text-left text-[14px] text-ds-text hover:bg-ds-raised", FOCUS)}>
            <Icon name="clock" size={16} className="shrink-0 text-ds-muted" />
            <span className="min-w-0 flex-1">{unsortedLine(notes.length)}</span>
            <Icon name="chevronRight" size={16} className={cx("shrink-0 text-ds-muted", showNotes && "rotate-90")} />
          </button>
          {showNotes ? (
            <ul aria-label="Your words, not sorted yet" className="flex flex-col divide-y divide-ds-line border-y border-ds-line">
              {[...notes].reverse().map((n) => row(n.id, "note", n.id, n.text, noteSource(n)))}
            </ul>
          ) : null}
        </div>
      ) : null}
      {error ? (
        <InlineNotice tone="danger" live>
          {error}
        </InlineNotice>
      ) : null}
      <TellClaude type={type} />
    </div>
  );
}

function TellClaude({ type }: { type: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [words, setWords] = useState("");
  const [talking, setTalking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const save = () =>
    start(async () => {
      setError(null);
      const r = await tellClaudeAction(words, type).catch(() => ({ ok: false as const, error: "Something went wrong. Nothing was saved." }));
      if (!r.ok) return setError(r.error);
      setOpen(false);
      setWords("");
      router.refresh();
    });
  return (
    <div>
      <Button variant="outline" onClick={() => setOpen(true)}>
        Tell Claude something
      </Button>
      <Sheet
        open={open}
        onClose={() => setOpen(false)}
        title="Tell Claude something"
        footer={
          <>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button variant="solid" disabled={busy || talking || !words.trim()} onClick={save} className="sm:min-w-32">
              {busy ? "Saving…" : "Save"}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <SayBox label="For all your videos" placeholder="For example: the words popping up as I said them worked really well." helper="What worked, or what to do more or less of." value={words} onChange={setWords} onTalking={setTalking} live={open} />
          {error ? (
            <InlineNotice tone="danger" live>
              {error}
            </InlineNotice>
          ) : null}
        </div>
      </Sheet>
    </div>
  );
}
