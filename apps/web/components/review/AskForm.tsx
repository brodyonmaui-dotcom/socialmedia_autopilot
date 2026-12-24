"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import { askForEditAction } from "../../app/review/ask-actions.js";
import { ASK_PLACEHOLDER, ASK_STYLES, askStyle } from "../../lib/review/asks.js";
import { NO_ANSWER } from "../../lib/review/view.js";
import { Button, cx, FOCUS, Icon, InlineNotice, Select } from "../ui/index.js";
import { SayBox } from "./SayBox.js";

/**
 * "Make an edit": a style, what he wants in his own words (typed or spoken), Send. It goes on Claude's list. The same form
 * sits under a clip in the Library, in Select mode (`clipIds`) and behind "Make an edit" in Review (no clips: Claude picks).
 * `live` = the form is open (the microphone only exists then).
 */
export function AskForm({ clipIds = [], live, autoWords = "", helper, onSent }: { clipIds?: string[]; live: boolean; autoWords?: string; helper?: string; onSent?: (note: string) => void }) {
  const [style, setStyle] = useState("");
  const [words, setWords] = useState(autoWords);
  const [talking, setTalking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const empty = !style && !words.trim() && clipIds.length === 0;

  const send = () =>
    start(async () => {
      setError(null);
      const r = await askForEditAction({ style, words, clipIds }).catch(() => ({ ok: false as const, error: NO_ANSWER }));
      if (!r.ok) return setError(r.error);
      setWords("");
      setStyle("");
      if (onSent) onSent(r.note);
      else setSent(r.note);
    });

  if (sent)
    return (
      <div role="status" className="flex flex-col items-start gap-3">
        <p className="flex items-start gap-2 text-[15px] text-ds-text">
          <Icon name="check" size={18} className="mt-0.5 shrink-0 text-ds-accent-fg" />
          <span>{sent}</span>
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <Link href="/review" className={cx("inline-flex min-h-11 items-center rounded-ds-sm px-1 text-[15px] font-semibold text-ds-accent-fg hover:bg-ds-raised", FOCUS)}>
            See Claude&rsquo;s list
          </Link>
          <Button variant="ghost" size="sm" onClick={() => setSent(null)}>
            Ask for another
          </Button>
        </div>
      </div>
    );

  return (
    <div className="flex flex-col gap-4">
      <Select label="Style" value={style} onChange={(e) => setStyle(e.target.value)} helper={askStyle(style).hint}>
        {ASK_STYLES.map((s) => (
          <option key={s.value} value={s.value}>
            {s.label}
          </option>
        ))}
      </Select>
      <SayBox label="What do you want?" placeholder={ASK_PLACEHOLDER} helper="Song, length, light, words: whatever matters to you." value={words} onChange={setWords} onTalking={setTalking} live={live} />
      {helper ? <p className="ds-helper">{helper}</p> : null}
      {error ? (
        <InlineNotice tone="danger" live>
          {error}
        </InlineNotice>
      ) : null}
      <Button disabled={busy || talking || empty} onClick={send} className="self-start">
        {busy ? "Sending…" : "Send to Claude"}
      </Button>
    </div>
  );
}
