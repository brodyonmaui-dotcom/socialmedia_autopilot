"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { keepVersionAction } from "../../app/review/actions.js";
import { askFirstAction, claudeListAction, removeAskAction, startNowAction } from "../../app/review/ask-actions.js";
import type { ClaudeList as ListData, ListRow } from "../../lib/review/asks.js";
import { Badge, Button, Chip, cx, FOCUS, Icon, InlineNotice, Thumb } from "../ui/index.js";
import { ProgressBar } from "../ui/ProgressBar.js";
import { DiscardSheet } from "./DiscardSheet.js";
import { RedoSheet } from "./RedoSheet.js";

const ONE_LINE = "overflow-hidden text-ellipsis whitespace-nowrap";
const LOOK_MS = 20_000;

/**
 * Claude's list: every video it's making or going to make, in order, with a bar and the time that's left. What he asked
 * for and what he sent back stand in one list. Looks again every 20 seconds; when one is done, the page brings its card.
 */
export function ClaudeList({ initial }: { initial: ListData }) {
  const router = useRouter();
  const [list, setList] = useState(initial);
  const shown = useRef(initial);
  useEffect(() => {
    shown.current = initial;
    setList(initial);
  }, [initial]);
  useEffect(() => {
    let on = true;
    const look = async () => {
      if (document.visibilityState !== "visible") return;
      const fresh = await claudeListAction().catch(() => null);
      if (!on || !fresh) return;
      const gone = shown.current.rows.some((r) => !r.cant && !fresh.rows.some((f) => f.id === r.id));
      shown.current = fresh;
      setList(fresh);
      if (gone) router.refresh(); // its video is in Review now
    };
    const h = setInterval(look, LOOK_MS);
    document.addEventListener("visibilitychange", look);
    return () => {
      on = false;
      clearInterval(h);
      document.removeEventListener("visibilitychange", look);
    };
  }, [router]);

  return (
    <section aria-labelledby="claude-list" className="mb-3 rounded-ds-lg border border-ds-line bg-ds-card p-4 lg:mb-4 lg:p-5">
      <div className="flex items-center gap-2">
        <h2 id="claude-list" className="ds-heading text-ds-text">
          Claude&rsquo;s list
        </h2>
        {list.rows.length ? <Badge>{list.rows.length}</Badge> : null}
      </div>
      <p className={cx("mt-1 flex items-start gap-1.5 text-[14px]", list.late ? "text-ds-text" : "text-ds-muted")}>
        {list.late ? <Icon name="alert" size={16} className="mt-0.5 shrink-0 text-ds-warn" /> : null}
        <span>{list.head}</span>
      </p>
      {list.canStart ? <StartNow /> : null}
      {list.rows.length ? (
        <ol aria-label="Videos Claude makes, in order" className="mt-3 flex flex-col divide-y divide-ds-line">
          {list.rows.map((r, i) => (
            <Row key={r.id} row={r} n={i + 1} only={list.rows.length === 1} />
          ))}
        </ol>
      ) : null}
    </section>
  );
}

/** Claude doesn't have to wait for its next time. */
function StartNow() {
  const [error, setError] = useState<string | null>(null);
  const [busy, start] = useTransition();
  return (
    <div className="mt-3 flex flex-col items-start gap-2">
      <Button
        variant="outline"
        disabled={busy}
        onClick={() =>
          start(async () => {
            setError(null);
            const r = await startNowAction().catch(() => ({ ok: false, error: undefined }));
            if (!r.ok) setError(r.error ?? "That didn't work. Reload the page and try again.");
          })
        }
      >
        {busy ? "Starting" : "Start now"}
      </Button>
      {error ? (
        <InlineNotice tone="danger" live>
          {error}
        </InlineNotice>
      ) : null}
    </div>
  );
}

function Row({ row, n, only }: { row: ListRow; n: number; only: boolean }) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const said = [...row.chips, ...(row.said ? [row.said] : [])].join(". ");
  const act = (fn: () => Promise<{ ok: boolean; error?: string }>) =>
    start(async () => {
      setError(null);
      const r = await fn().catch(() => ({ ok: false, error: undefined }));
      if (!r.ok) setError(r.error ?? "That didn't work. Reload the page and try again.");
    });
  const line = row.stage ? `${row.stage}. ${row.when}` : row.when;
  return (
    <li className="py-1 first:pt-0 last:pb-0">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className={cx("-mx-2 flex w-[calc(100%+1rem)] min-w-0 items-center gap-3 rounded-ds-sm px-2 py-2 text-left hover:bg-ds-raised", FOCUS)}>
        <span aria-hidden="true" className="ds-num w-4 shrink-0 text-right text-[14px] text-ds-muted">
          {row.cant ? "" : n}
        </span>
        <Thumb mediaId={row.thumbId} alt="" className="w-9" />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className={cx(ONE_LINE, "text-[15px] font-semibold text-ds-text")}>{row.title}</span>
          <span className={cx(ONE_LINE, "text-[13px] text-ds-muted")}>{said ? `“${said}”` : row.kind === "own" ? "Claude's own idea" : row.kind === "redo" ? "A fresh version" : "No words, Claude decides"}</span>
          <span className="ds-num flex items-start gap-1 text-[13px] text-ds-text">
            {row.cant ? <Icon name="alert" size={14} className="mt-0.5 shrink-0 text-ds-warn" /> : null}
            <span className="min-w-0">{line}</span>
          </span>
          {row.share !== null ? <ProgressBar value={row.share} label={`${row.title}: ${line}`} size="lg" className="mt-1" /> : null}
        </span>
        <Icon name="chevronRight" size={18} className={cx("shrink-0 text-ds-muted", open && "rotate-90")} />
      </button>
      {open ? (
        <div className="flex flex-col gap-4 pb-3 pt-2 sm:flex-row">
          {row.old ? (
            <video controls playsInline preload="none" poster={row.old.posterUrl ?? undefined} aria-label={`${row.title}, the version you sent back`} src={row.old.clipUrl} className="aspect-[9/16] w-[min(60%,180px)] shrink-0 self-center rounded-ds-sm bg-ds-raised object-cover sm:self-start" />
          ) : null}
          <div className="flex min-w-0 flex-1 flex-col items-start gap-3">
            {row.problem ? <p className="text-[14px] text-ds-text">{row.problem}</p> : null}
            {row.chips.length ? (
              <div className="flex flex-wrap gap-2">
                {row.chips.map((c) => (
                  <Chip key={c}>{c}</Chip>
                ))}
              </div>
            ) : null}
            {row.said ? <p className="whitespace-pre-line text-[14px] leading-snug text-ds-text">{row.said}</p> : null}
            {row.clips.length > 1 ? <p className="text-[13px] text-ds-muted">Clips: {row.clips.join(", ")}</p> : null}
            {row.sent ? <p className="ds-num text-[13px] text-ds-muted">{row.sent}</p> : null}
            {row.kind === "ask" ? (
              <div className="flex flex-wrap gap-2">
                {!row.cant && !row.first && !only && row.share === null ? (
                  <Button variant="outline" disabled={busy} onClick={() => act(() => askFirstAction(row.id))}>
                    Do this first
                  </Button>
                ) : null}
                <Button variant={row.cant ? "outline" : "ghost"} disabled={busy} onClick={() => act(() => removeAskAction(row.id))}>
                  {row.cant ? "OK, take it off" : "Take off the list"}
                </Button>
              </div>
            ) : row.old ? (
              <div className="flex flex-wrap gap-2">
                {row.cant ? <RedoSheet mediaId={row.old.mediaId} disabled={busy} /> : null}
                {row.old.byClaude ? (
                  <Button variant="outline" disabled={busy} onClick={() => act(() => keepVersionAction(row.old!.mediaId))}>
                    Keep this version
                  </Button>
                ) : null}
                <DiscardSheet mediaId={row.old.mediaId} disabled={busy} />
              </div>
            ) : null}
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
