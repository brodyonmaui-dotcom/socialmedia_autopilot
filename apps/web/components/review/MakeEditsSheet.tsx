"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import type { AutoPickPreview } from "@autopilot/media/src/auto-edit-store.js";
import type { EditTemplate } from "@autopilot/media/src/template-settings.js";
import { previewAutoPickAction, queueAutoPickAction } from "../../app/review/actions.js";
import { AUTO_EDIT_TYPE_HINT } from "../../lib/library/type-bulk.js";
import { DEFAULT_MAKE_TEMPLATE, editsButtonLabel, MAKE_TEMPLATES, nothingText, previewRow, templateChoice } from "../../lib/review/make.js";
import { Button, ButtonLink, Icon, InlineNotice, Sheet, Thumb } from "../ui/index.js";
import { ChoiceChips, type ChoiceOption } from "../ui/ChoiceChips.js";

const OPTIONS: ChoiceOption<EditTemplate>[] = MAKE_TEMPLATES.map((t) => ({ value: t.value, label: t.label }));

interface Preview {
  template: EditTemplate;
  poolSize: number;
  edits: AutoPickPreview[];
  reason: string | null;
}

/**
 * "Make edits" (button + sheet): pick a template, see what it would use (days, exercises and their labels; a plain reason
 * when nothing fits), then "Make N edits". Or pick clips yourself in the Library. Nothing is scheduled: edits wait in Review.
 */
export function MakeEditsSheet({ primary = false }: { primary?: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [template, setTemplate] = useState<EditTemplate>(DEFAULT_MAKE_TEMPLATE);
  const [data, setData] = useState<Preview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, load] = useTransition();
  const [making, make] = useTransition();

  const look = (t: EditTemplate) => {
    setError(null);
    setData(null);
    load(async () => {
      const r = await previewAutoPickAction(t);
      if (r.ok) setData({ template: r.template, poolSize: r.poolSize, edits: r.edits, reason: r.reason });
      else setError(r.error);
    });
  };
  const show = () => {
    setOpen(true);
    look(template);
  };
  const pick = (t: EditTemplate) => {
    setTemplate(t);
    look(t);
  };
  const go = () =>
    make(async () => {
      const r = await queueAutoPickAction(template);
      if (!r.ok) return setError(r.error);
      if (r.ids.length === 0) return setError(r.errors[0] ?? "Nothing could be started.");
      setOpen(false);
      router.refresh();
    });

  const n = data && data.template === template ? data.edits.length : 0;
  const fresh = data && data.template === template ? data : null;
  const choice = templateChoice(template);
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
          <ChoiceChips legend="What kind of edit" name="make-template" options={OPTIONS} value={template} onChange={pick} columns="grid-cols-2 sm:grid-cols-3" helper={choice.hint} />
          <section aria-labelledby="auto-pick" aria-live="polite">
            <h3 id="auto-pick" className="text-[15px] font-semibold text-ds-text">
              What it would use
            </h3>
            <p className="mt-1 text-[13px]">Picked from your newest clips you haven&apos;t used yet. Nothing is scheduled: every edit waits here for you.</p>
            <p className="mt-1 text-[13px]">{AUTO_EDIT_TYPE_HINT}.</p>
            {loading && !fresh ? <p className="mt-3 text-[14px]">Looking through your clips…</p> : null}
            {fresh && n === 0 ? (
              <p className="mt-3 flex items-start gap-2 text-[14px] text-ds-text">
                <Icon name="alert" size={16} className="mt-0.5 shrink-0 text-ds-warn" />
                <span>{nothingText(template, fresh.poolSize, fresh.reason)}</span>
              </p>
            ) : null}
            {fresh && n > 0 ? (
              <ul aria-label="What it would use" className="mt-3 flex flex-col divide-y divide-ds-line border-y border-ds-line">
                {fresh.edits.map((e) => {
                  const row = previewRow(e);
                  return (
                    <li key={e.sessionKey} className="flex flex-col gap-2 py-3">
                      <p className="text-[14px] font-semibold text-ds-text">
                        {row.heading}
                        <span className="ds-num font-normal text-ds-muted"> · {row.clips === 1 ? "1 clip" : `${row.clips} clips`}</span>
                      </p>
                      {row.details.length ? (
                        <ul className="flex flex-col gap-0.5 text-[13px] text-ds-muted">
                          {row.details.map((d, i) => (
                            <li key={`${i}-${d}`}>{d}</li>
                          ))}
                        </ul>
                      ) : null}
                      <ul className="flex gap-1.5 overflow-x-auto" aria-label="Clips it would use">
                        {e.clips.slice(0, 8).map((c) => (
                          <li key={c.mediaId}>
                            <Thumb mediaId={c.posterUrl ? c.mediaId : null} alt={`${c.name ?? "Clip"} poster`} className="w-10" />
                          </li>
                        ))}
                        {e.clips.length > 8 ? <li className="ds-num self-center pl-1 text-[13px] text-ds-muted">+{e.clips.length - 8}</li> : null}
                      </ul>
                    </li>
                  );
                })}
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
