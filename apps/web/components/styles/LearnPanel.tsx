"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import type { StyleLearnState } from "@autopilot/media/src/auto-edit-store.js";
import type { StyleType } from "@autopilot/media/src/style.js";
import { acceptLearnAction, pollLearnAction, requestLearnAction } from "../../app/styles/actions.js";
import { fmtLength } from "../../lib/review/view.js";
import { learnPhase } from "../../lib/styles/form.js";
import type { ExampleCandidate } from "../../lib/styles/load.js";
import { Button, ButtonLink, Checkbox, InlineNotice, Thumb } from "../ui/index.js";
import { ChangeList } from "./ChangeList.js";

const MAX = 5;

/** Learn from examples: pick 1 to 5 of your finished videos, see what the app measured, then "Use these". */
export function LearnPanel({ type, learn, candidates }: { type: StyleType; learn: StyleLearnState | null; candidates: ExampleCandidate[] }) {
  const router = useRouter();
  const [state, setState] = useState(learn);
  const [picked, setPicked] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const phase = learnPhase(state);
  useEffect(() => setState(learn), [learn]);
  useEffect(() => {
    if (phase !== "working") return;
    let live = true;
    const h = setInterval(async () => {
      const s = await pollLearnAction(type);
      if (live && s) setState(s);
    }, 4000);
    return () => {
      live = false;
      clearInterval(h);
    };
  }, [phase, type]);

  const toggle = (id: string, on: boolean) => setPicked((cur) => (on ? (cur.length >= MAX ? cur : [...cur, id]) : cur.filter((x) => x !== id)));
  const send = () =>
    start(async () => {
      setError(null);
      const r = await requestLearnAction(type, picked);
      if (!r.ok) return setError(r.error);
      setState({ status: "queued", exampleIds: picked, requestedAt: new Date().toISOString() });
      setPicked([]);
    });
  const use = () =>
    start(async () => {
      setError(null);
      const r = await acceptLearnAction(type);
      if (!r.ok) return setError(r.error);
      router.refresh();
    });

  return (
    <div className="flex flex-col gap-4">
      <p className="text-[14px] text-ds-muted">
        Pick 1 to {MAX} finished videos that look the way you want. The app measures their length, cuts and sound, and suggests settings. Your examples are never used as footage.
      </p>

      {phase === "working" ? <InlineNotice live>Measuring your examples. This takes a few minutes; you can leave this page.</InlineNotice> : null}
      {phase === "failed" ? (
        <InlineNotice tone="danger" live>
          {state?.error ?? "The examples couldn't be measured."} Try other videos.
        </InlineNotice>
      ) : null}
      {phase === "ready" && state?.proposed ? (
        <div className="flex flex-col gap-3 rounded-ds-sm border border-ds-line p-3">
          <p className="text-[15px] font-semibold text-ds-text">What it learned</p>
          {state.description ? <p className="text-[14px] text-ds-muted">{state.description}</p> : null}
          <ChangeList changes={state.changes ?? []} empty="These match your current settings, so nothing would change." />
          <div className="flex flex-wrap gap-2">
            <Button onClick={use} disabled={busy || !(state.changes ?? []).length}>
              {busy ? "Saving…" : "Use these"}
            </Button>
          </div>
        </div>
      ) : null}
      {phase === "used" ? <InlineNotice live>These settings are saved as your {type} style.</InlineNotice> : null}

      {candidates.length === 0 ? (
        <div className="flex flex-col items-start gap-2">
          <p className="text-[14px] text-ds-text">No finished videos to learn from yet.</p>
          <ButtonLink href="/library/upload" variant="outline">
            Upload example videos
          </ButtonLink>
        </div>
      ) : (
        <>
          <fieldset>
            <legend className="ds-label mb-2 text-ds-muted">
              Your videos ({picked.length} of {MAX} picked)
            </legend>
            <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
              {candidates.map((c) => {
                const on = picked.includes(c.mediaId);
                return (
                  <li key={c.mediaId} className="flex min-w-0 flex-col gap-1.5 rounded-ds-sm border border-ds-line p-2">
                    <Thumb mediaId={c.hasPoster ? c.mediaId : null} alt={`${c.label} poster`} duration={fmtLength(c.durationS) || null} className="w-full" />
                    <Checkbox label={<span className="block truncate text-[14px]">{c.label}</span>} checked={on} disabled={!on && picked.length >= MAX} onChange={(e) => toggle(c.mediaId, e.target.checked)} />
                  </li>
                );
              })}
            </ul>
          </fieldset>
          <div className="flex flex-wrap items-center gap-3">
            <Button variant="outline" onClick={send} disabled={busy || picked.length === 0 || phase === "working"}>
              {busy ? "Starting…" : "Learn from these"}
            </Button>
            <ButtonLink href="/library/upload" variant="ghost">
              Upload more examples
            </ButtonLink>
          </div>
        </>
      )}
      {error ? (
        <InlineNotice tone="danger" live>
          {error}
        </InlineNotice>
      ) : null}
    </div>
  );
}
