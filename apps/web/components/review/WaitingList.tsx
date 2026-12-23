"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { keepVersionAction } from "../../app/review/actions.js";
import type { WaitingEdit } from "../../lib/review/load.js";
import { Badge, Button, Chip, cx, FOCUS, Icon, InlineNotice, Thumb } from "../ui/index.js";
import { DiscardSheet } from "./DiscardSheet.js";

const ONE_LINE = "overflow-hidden text-ellipsis whitespace-nowrap";

/** Edits the creator sent back: one line each near the top of Review, until the new version arrives. Open a line to see the old video and what was said. */
export function WaitingList({ items }: { items: WaitingEdit[] }) {
  if (items.length === 0) return null;
  const claude = items.every((i) => i.byClaude);
  return (
    <section aria-labelledby="waiting-title" className="mb-3 rounded-ds-lg border border-ds-line bg-ds-card p-4 lg:mb-4 lg:p-5">
      <div className="flex items-center gap-2">
        <h2 id="waiting-title" className="ds-heading text-ds-text">
          {claude ? "Waiting for Claude" : "Being redone"}
        </h2>
        <Badge>{items.length}</Badge>
      </div>
      <p className="mt-1 text-[13px] text-ds-muted">{claude ? "You sent these back. Claude redoes them in its next session, then they show up below." : "You sent these back. The new versions show up below when they're done."}</p>
      <ul aria-label="Sent back" className="mt-3 flex flex-col divide-y divide-ds-line">
        {items.map((i) => (
          <WaitingRow key={i.mediaId} item={i} />
        ))}
      </ul>
    </section>
  );
}

function WaitingRow({ item }: { item: WaitingEdit }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const said = [...item.chips, ...(item.words ? [item.words] : [])].join(". ");
  const keep = () =>
    start(async () => {
      setError(null);
      const r = await keepVersionAction(item.mediaId).catch(() => ({ ok: false as const, error: "Something went wrong. Nothing was changed. Try again." }));
      if (r.ok) router.refresh();
      else setError(r.error);
    });
  return (
    <li className="py-1 first:pt-0 last:pb-0">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className={cx("-mx-2 flex w-[calc(100%+1rem)] min-w-0 items-center gap-3 rounded-ds-sm px-2 py-2 text-left hover:bg-ds-raised", FOCUS)}>
        <Thumb mediaId={item.mediaId} alt="" className="w-9" />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className={cx(ONE_LINE, "text-[15px] font-semibold text-ds-text")}>{item.name}</span>
          <span className={cx(ONE_LINE, "text-[13px] text-ds-muted")}>{said ? `“${said}”` : "No note, just a fresh version"}</span>
          <span className="ds-num text-[13px] text-ds-muted">{item.failed ? "The last try didn't work. Claude tries again next session." : `Sent ${item.sent}`}</span>
        </span>
        {item.byClaude ? null : <Chip tone="accent">Being made now</Chip>}
        <Icon name="chevronRight" size={18} className={cx("shrink-0 text-ds-muted", open && "rotate-90")} />
      </button>
      {open ? (
        <div className="flex flex-col gap-4 pb-3 pt-2 sm:flex-row">
          <video controls playsInline preload="metadata" poster={item.posterUrl ?? undefined} aria-label={`${item.name}, the version you sent back`} src={item.clipUrl} className="aspect-[9/16] w-[min(60%,180px)] shrink-0 self-center rounded-ds-sm bg-ds-raised object-cover sm:self-start" />
          <div className="flex min-w-0 flex-1 flex-col items-start gap-3">
            {item.chips.length ? (
              <div className="flex flex-wrap gap-2">
                {item.chips.map((c) => (
                  <Chip key={c}>{c}</Chip>
                ))}
              </div>
            ) : null}
            {item.words ? <p className="whitespace-pre-line text-[14px] leading-snug text-ds-text">{item.words}</p> : null}
            <div className="flex flex-wrap gap-2">
              {item.byClaude ? (
                <Button variant="outline" disabled={busy} onClick={keep}>
                  Keep this version
                </Button>
              ) : null}
              <DiscardSheet mediaId={item.mediaId} disabled={busy} />
            </div>
            {error ? (
              <InlineNotice tone="danger" live>
                {error}
              </InlineNotice>
            ) : null}
          </div>
        </div>
      ) : null}
    </li>
  );
}
