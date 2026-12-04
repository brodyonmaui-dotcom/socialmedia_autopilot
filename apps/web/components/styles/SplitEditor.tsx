"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { GYM_SPLIT_BOUNDS, type GymSplit } from "@autopilot/media/src/template-settings.js";
import { saveGymSplitAction } from "../../app/styles/actions.js";
import { addDay, moveDay, removeDay, renameDay, SPLIT_MUSCLES, splitDraftOf, splitPayload, splitProblems, toggleMuscle } from "../../lib/styles/templates.js";
import { Button, ChipButton, Icon, IconButton, Input } from "../ui/index.js";
import { SaveNote, type SaveMsg } from "./SaveNote.js";

/**
 * "My split": the training days in order, each with a name and its muscles. It names the days in a day breakdown and orders
 * a split breakdown. No days = names are worked out from the exercises. Names are checked server-side: no places.
 */
export function SplitEditor({ split }: { split: GymSplit }) {
  const router = useRouter();
  const [days, setDays] = useState(() => splitDraftOf(split));
  const [msg, setMsg] = useState<SaveMsg>(null);
  const [busy, start] = useTransition();
  const problems = splitProblems(days);

  const save = () =>
    start(async () => {
      setMsg(null);
      const r = await saveGymSplitAction(splitPayload(days));
      if (r.ok) {
        setMsg({ tone: "info", text: days.length ? "Saved. Day breakdowns and split breakdowns use your split." : "Cleared. Day names are worked out from the exercises." });
        router.refresh();
      } else setMsg({ tone: "danger", text: r.error });
    });

  return (
    <div className="flex flex-col gap-4">
      <p className="text-[14px] text-ds-muted">Name your training days and pick the muscles each one trains, in order. Use training names like “Push” or “Back &amp; Biceps”, never a place.</p>
      {days.length === 0 ? <p className="text-[14px] text-ds-text">No split yet: the app works the day names out from the exercises in each workout.</p> : null}
      <ol aria-label="Your training days" className="flex flex-col gap-3">
        {days.map((d, i) => (
          <li key={i} className="flex flex-col gap-3 rounded-ds-sm border border-ds-line p-3">
            <div className="flex items-end gap-2">
              <Input label={`Day ${i + 1} name`} value={d.name} maxLength={GYM_SPLIT_BOUNDS.nameChars} autoComplete="off" placeholder="e.g. Push" onChange={(e) => setDays((cur) => renameDay(cur, i, e.target.value))} className="min-w-0 flex-1" />
              <IconButton label={`Move day ${i + 1} up`} icon="chevronUp" onClick={() => setDays((cur) => moveDay(cur, i, -1))} disabled={i === 0} />
              <IconButton label={`Move day ${i + 1} down`} icon="chevronDown" onClick={() => setDays((cur) => moveDay(cur, i, 1))} disabled={i === days.length - 1} />
              <IconButton label={`Remove day ${i + 1}`} icon="x" onClick={() => setDays((cur) => removeDay(cur, i))} />
            </div>
            <fieldset>
              <legend className="ds-label mb-1.5 text-ds-muted">Muscles (up to {GYM_SPLIT_BOUNDS.muscles})</legend>
              <div className="flex flex-wrap gap-2">
                {SPLIT_MUSCLES.map((m) => (
                  <ChipButton key={m} pressed={d.muscles.includes(m)} disabled={!d.muscles.includes(m) && d.muscles.length >= GYM_SPLIT_BOUNDS.muscles} onClick={() => setDays((cur) => toggleMuscle(cur, i, m))}>
                    {m}
                  </ChipButton>
                ))}
              </div>
            </fieldset>
          </li>
        ))}
      </ol>
      {problems.length ? (
        <ul className="flex flex-col gap-0.5 text-[13px] text-ds-muted">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" onClick={() => setDays((cur) => addDay(cur))} disabled={days.length >= GYM_SPLIT_BOUNDS.days}>
          <Icon name="plus" size={16} /> Add a day
        </Button>
        <Button onClick={save} disabled={busy || problems.length > 0}>
          {busy ? "Saving…" : days.length ? "Save my split" : "Save (no split)"}
        </Button>
      </div>
      <SaveNote msg={msg} />
    </div>
  );
}
