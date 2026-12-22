"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import type { AutoEditJob } from "@autopilot/media/src/auto-edit-store.js";
import { pollEditsAction } from "../../app/review/actions.js";
import { hasBusy, jobChip, jobsSummary, POLL_MS, pollShouldRefresh, typeName } from "../../lib/review/view.js";
import { Chip, DataList, DataRow, Icon } from "../ui/index.js";

/**
 * Edits being made (and the last day's failures). Polls while anything is queued or running, then refreshes the page.
 * `elsewhere`: redos the waiting group already shows (still polled, not listed twice).
 */
export function EditJobs({ initial, elsewhere = [] }: { initial: AutoEditJob[]; elsewhere?: string[] }) {
  const router = useRouter();
  const [jobs, setJobs] = useState(initial);
  const prev = useRef(new Set(initial.filter((j) => j.status === "queued" || j.status === "running").map((j) => j.id)));
  useEffect(() => setJobs(initial), [initial]);
  useEffect(() => {
    if (!hasBusy(jobs)) return;
    let live = true;
    const tick = async () => {
      const fresh = await pollEditsAction(jobs.filter((j) => j.status === "queued" || j.status === "running").map((j) => j.id));
      if (!live || fresh.length === 0) return;
      const done = pollShouldRefresh(prev.current, fresh);
      setJobs((cur) => cur.map((j) => fresh.find((f) => f.id === j.id) ?? j));
      if (done) router.refresh();
    };
    const h = setInterval(tick, POLL_MS);
    return () => {
      live = false;
      clearInterval(h);
    };
  }, [jobs, router]);

  const shown = jobs.filter((j) => j.status !== "done" && !elsewhere.includes(j.id));
  if (shown.length === 0) return null;
  const summary = jobsSummary(shown);
  return (
    <section aria-label="Edits being made" className="mb-3 rounded-ds-lg border border-ds-line bg-ds-card p-4 lg:mb-4 lg:p-5">
      {summary ? (
        <p role="status" className="mb-2 flex items-center gap-2 text-[15px] font-semibold text-ds-text">
          <Icon name="clock" size={16} className="shrink-0" />
          {summary}
        </p>
      ) : null}
      <DataList label="Edits being made">
        {shown.map((j) => {
          const c = jobChip(j);
          return (
            <DataRow
              key={j.id}
              title={`${typeName(j.videoType)} edit`}
              meta={j.status === "failed" && j.error ? j.error : `${j.sourceCount === 1 ? "1 clip" : `${j.sourceCount} clips`}`}
              wrapMeta
              trailing={<Chip tone={c.tone}>{c.label}</Chip>}
            />
          );
        })}
      </DataList>
    </section>
  );
}
