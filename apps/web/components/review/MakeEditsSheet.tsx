"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import type { AutoPickPreview } from "@autopilot/media/src/auto-edit-store.js";
import { previewAutoPickAction, queueAutoPickAction } from "../../app/review/actions.js";
import { dayLabelOf, editsButtonLabel } from "../../lib/review/make.js";
import { AUTO_EDIT_TYPE_HINT } from "../../lib/library/type-bulk.js";
import { typeName } from "../../lib/review/view.js";
import { Button, ButtonLink, Icon, InlineNotice, Sheet, Thumb } from "../ui/index.js";

/** "Make edits" (button + sheet): auto-pick from my gym clips (shows the sessions first), or pick clips in the Library. */
export function MakeEditsSheet({ primary = false }: { primary?: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<{ poolSize: number; edits: AutoPickPreview[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, load] = useTransition();
  const [making, make] = useTransition();

  const show = () => {
    setOpen(true);
    setError(null);
    load(async () => {
      const r = await previewAutoPickAction();
      if (r.ok) setData({ poolSize: r.poolSize, edits: r.edits });
      else setError(r.error);
    });
  };
  const go = () =>
    make(async () => {
      const r = await queueAutoPickAction();
      if (!r.ok) return setError(r.error);
      if (r.ids.length === 0) return setError(r.errors[0] ?? "Nothing could be started.");
      setOpen(false);
      router.refresh();
    });

  const n = data?.edits.length ?? 0;
  return (
    <>
      <Button variant={primary ? "solid" : "outline"} onClick={show}>
        Make edits
      </Button>
      <Sheet
        open={open}
        onClose={() => setOpen(false)}
        title="Make edits"
        footer={
          <Button disabled={n === 0 || making || loading} onClick={go}>
            {making ? "Starting…" : editsButtonLabel(n)}
          </Button>
        }
      >
        <div className="flex flex-col gap-4">
          <section aria-labelledby="auto-pick">
            <h3 id="auto-pick" className="text-[15px] font-semibold text-ds-text">
              Auto-pick from my gym clips
            </h3>
            <p className="mt-1 text-[13px]">One edit per training session, from clips you haven&apos;t used yet. Nothing is scheduled: every edit waits here for you.</p>
            <p className="mt-1 text-[13px]">{AUTO_EDIT_TYPE_HINT}.</p>
            {loading && !data ? <p className="mt-3 text-[14px]">Looking through your clips…</p> : null}
            {data && n === 0 ? (
              <p className="mt-3 text-[14px] text-ds-text">
                No sessions to edit right now ({data.poolSize === 1 ? "1 unused clip" : `${data.poolSize} unused clips`}). Upload or sort more clips first.
              </p>
            ) : null}
            {data && n > 0 ? (
              <ul aria-label="Sessions it would use" className="mt-3 flex flex-col divide-y divide-ds-line border-y border-ds-line">
                {data.edits.map((e) => (
                  <li key={e.sessionKey} className="flex flex-col gap-2 py-3">
                    <p className="text-[14px] font-semibold text-ds-text">
                      {typeName(e.videoType)} · {dayLabelOf(e.day)}
                      {e.folder ? ` · ${e.folder}` : ""}
                      <span className="ds-num font-normal text-ds-muted"> · {e.clips.length === 1 ? "1 clip" : `${e.clips.length} clips`}</span>
                    </p>
                    <ul className="flex gap-1.5 overflow-x-auto" aria-label="Clips in this session">
                      {e.clips.slice(0, 8).map((c) => (
                        <li key={c.mediaId}>
                          <Thumb mediaId={c.posterUrl ? c.mediaId : null} alt={`${c.name ?? "Clip"} poster`} className="w-10" />
                        </li>
                      ))}
                      {e.clips.length > 8 ? <li className="ds-num self-center pl-1 text-[13px] text-ds-muted">+{e.clips.length - 8}</li> : null}
                    </ul>
                  </li>
                ))}
              </ul>
            ) : null}
          </section>
          <section aria-labelledby="pick-clips" className="border-t border-ds-line pt-4">
            <h3 id="pick-clips" className="text-[15px] font-semibold text-ds-text">
              Pick clips
            </h3>
            <p className="mt-1 text-[13px]">Choose the clips yourself: in the Library, tap Select, tick the clips and choose Make an edit.</p>
            <ButtonLink href="/library?select=1" variant="outline" className="mt-3">
              <Icon name="library" size={16} /> Open the Library
            </ButtonLink>
          </section>
          {error ? (
            <InlineNotice tone="danger" live>
              {error}
            </InlineNotice>
          ) : null}
        </div>
      </Sheet>
    </>
  );
}
