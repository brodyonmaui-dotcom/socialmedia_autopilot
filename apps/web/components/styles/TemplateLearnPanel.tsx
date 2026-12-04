"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import type { LearnableTemplate } from "@autopilot/media/src/template-settings.js";
import { acceptTemplateProposalAction, pollTemplateLearnAction, requestTemplateLearnAction } from "../../app/styles/actions.js";
import { fmtLength } from "../../lib/review/view.js";
import { EXAMPLE_PROMISE } from "../../lib/styles/examples.js";
import { learnPhase } from "../../lib/styles/form.js";
import type { TemplateLearnData } from "../../lib/styles/load.js";
import { Button, ButtonLink, Checkbox, InlineNotice, Thumb } from "../ui/index.js";
import { ChangeList } from "./ChangeList.js";

const MAX = 5;

/**
 * "Learn from examples" for one template: the videos marked as its style examples (Library: Use as style example…),
 * Learn, then the worker measures them, then what would change, then "Use these". Examples are never posted or used as footage.
 */
export function TemplateLearnPanel({ template, name, data }: { template: LearnableTemplate; name: string; data: TemplateLearnData }) {
  const router = useRouter();
  const [state, setState] = useState(data.learn);
  const [picked, setPicked] = useState<string[]>(() => data.examples.slice(0, MAX).map((e) => e.mediaId));
  const [error, setError] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const phase = learnPhase(state);
  useEffect(() => setState(data.learn), [data.learn]);
  useEffect(() => {
    if (phase !== "working") return;
    let live = true;
    const h = setInterval(async () => {
      const s = await pollTemplateLearnAction(template);
      if (live && s) setState(s);
    }, 4000);
    return () => {
      live = false;
      clearInterval(h);
    };
  }, [phase, template]);

  const toggle = (id: string, on: boolean) => setPicked((cur) => (on ? (cur.length >= MAX || cur.includes(id) ? cur : [...cur, id]) : cur.filter((x) => x !== id)));
  const learn = () =>
    start(async () => {
      setError(null);
      const r = await requestTemplateLearnAction(template, picked);
      if (!r.ok) return setError(r.error);
      setState({ status: "queued", template, exampleIds: picked, requestedAt: new Date().toISOString() });
    });
  const use = () =>
    start(async () => {
      setError(null);
      const r = await acceptTemplateProposalAction(template);
      if (!r.ok) return setError(r.error);
      router.refresh();
    });

  return (
    <div className="flex flex-col gap-3">
      <p className="text-[14px] text-ds-muted">
        Show it other creators&apos; {name.toLowerCase()} videos you like. It measures them (lengths, text heights, how they cut) and suggests numbers. {EXAMPLE_PROMISE}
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
          <ChangeList changes={state.changes ?? []} empty="These match what it already follows, so nothing would change." />
          <div>
            <Button onClick={use} disabled={busy || !(state.changes ?? []).length}>
              {busy ? "Saving…" : "Use these"}
            </Button>
          </div>
        </div>
      ) : null}
      {phase === "used" ? <InlineNotice live>These numbers are saved for {name.toLowerCase()} edits.</InlineNotice> : null}

      {data.examples.length === 0 ? (
        <div className="flex flex-col items-start gap-2">
          <p className="text-[14px] text-ds-text">No {name.toLowerCase()} examples yet. In the Library tap Select, tick the videos and choose Use as style example.</p>
          <ButtonLink href="/library?select=1&status=all" variant="outline">
            Open the Library
          </ButtonLink>
        </div>
      ) : (
        <>
          <fieldset>
            <legend className="ds-label mb-2 text-ds-muted">
              Examples ({picked.length} of {MAX} picked)
            </legend>
            <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
              {data.examples.map((ex) => {
                const on = picked.includes(ex.mediaId);
                return (
                  <li key={ex.mediaId} className="flex min-w-0 flex-col gap-1.5 rounded-ds-sm border border-ds-line p-2">
                    <Thumb mediaId={ex.posterUrl ? ex.mediaId : null} alt={`${ex.name ?? "Example"} poster`} duration={fmtLength(ex.durationS) || null} className="w-full" />
                    <Checkbox label={<span className="block truncate text-[14px]">{ex.name ?? "Example video"}</span>} checked={on} disabled={!on && picked.length >= MAX} onChange={(e) => toggle(ex.mediaId, e.target.checked)} />
                  </li>
                );
              })}
            </ul>
          </fieldset>
          <div className="flex flex-wrap items-center gap-3">
            <Button variant="outline" onClick={learn} disabled={busy || picked.length === 0 || phase === "working"}>
              {busy ? "Starting…" : "Learn"}
            </Button>
            <Link href="/library?status=examples" className="inline-flex min-h-11 items-center text-[14px] font-semibold text-ds-accent-fg hover:underline">
              Manage examples in the Library
            </Link>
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
