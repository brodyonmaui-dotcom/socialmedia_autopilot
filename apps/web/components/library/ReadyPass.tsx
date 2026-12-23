"use client";

import { useRef, useState, useTransition } from "react";
import { archiveClipsAction, keepReadyAction, rawTakeAction, readyAgainAction, unarchiveClipsAction } from "../../app/library/clip-actions.js";
import type { ReadyCard, ReadyPass as ReadyData } from "../../lib/library/ready.js";
import { durationText } from "../../lib/library/screen.js";
import { shortDate } from "../../lib/library/sort-view.js";
import { AskForm } from "../review/AskForm.js";
import { Button, ButtonLink, Card, cx, EmptyState, FOCUS, InlineNotice, posterSrc, Sheet } from "../ui/index.js";
import { ProgressBar } from "../ui/ProgressBar.js";
import { UndoNote, type Undoable } from "./UndoNote.js";

const WRONG = "Something went wrong. Nothing was changed. Try again.";

/**
 * Going through Ready, one clip at a time: make an edit, only a raw take, keep, archive, or look at it later. The next clip
 * comes up by itself and the last tap can be undone. Single sets filed as Ready by mistake can all move in one tap.
 */
export function ReadyPass({ data, timeZone }: { data: ReadyData; timeZone: string }) {
  const [cards, setCards] = useState(data.cards);
  const [pieces, setPieces] = useState(data.pieces);
  const [note, setNote] = useState<Undoable | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [busy, start] = useTransition();
  const top = useRef<HTMLDivElement>(null);
  const card = cards[0] ?? null;
  const done = data.total - cards.length;

  /** Takes clips off the pile; Undo puts them back on top. */
  const leave = (ids: string[], text: string, undo?: () => Promise<{ ok: boolean }>) => {
    const cardsBefore = cards;
    const piecesBefore = pieces;
    const gone = new Set(ids);
    setCards((c) => c.filter((x) => !gone.has(x.mediaId)));
    setPieces((c) => c.filter((x) => !gone.has(x.id)));
    setNote({
      text,
      undo:
        undo &&
        (async () => {
          const r = await undo();
          if (r.ok) {
            setCards(cardsBefore);
            setPieces(piecesBefore);
          }
          return r;
        }),
    });
    top.current?.scrollIntoView({ block: "start" });
  };
  const run = (fn: () => Promise<string | null>) =>
    start(async () => {
      setError(null);
      setNote(null);
      setError(await fn().catch(() => WRONG));
    });
  const archive = (c: ReadyCard) =>
    run(async () => {
      const r = await archiveClipsAction([c.mediaId]);
      if (!r.ok) return r.error;
      leave([c.mediaId], "Archived.", () => unarchiveClipsAction(r.was));
      return null;
    });
  const raw = (ids: string[]) =>
    run(async () => {
      const r = await rawTakeAction(ids);
      if (!r.ok) return r.error;
      leave(r.ids, `Moved ${r.ids.length === 1 ? "it" : `${r.ids.length} clips`} to Raw takes.`, () => readyAgainAction(r.ids));
      return null;
    });
  const keep = (c: ReadyCard) =>
    run(async () => {
      if (!(await keepReadyAction([c.mediaId], true)).ok) return WRONG;
      leave([c.mediaId], "It stays in Ready.", () => keepReadyAction([c.mediaId], false));
      return null;
    });
  const later = (c: ReadyCard) => {
    setNote(null);
    setCards((all) => [...all.filter((x) => x !== c), c]);
  };

  return (
    <div ref={top} className="mx-auto flex w-full max-w-[560px] scroll-mt-20 flex-col gap-3 pb-8 lg:gap-4">
      {pieces.length > 1 ? (
        <Card as="div" bodyClassName="gap-3">
          <p className="text-[15px] font-semibold text-ds-text">{pieces.length} of these look like single sets, not finished videos.</p>
          <p className="text-[14px] text-ds-muted">Move them to Raw takes in one go. Claude can still cut from them, they just never post as they are.</p>
          <Button disabled={busy} onClick={() => raw(pieces.map((p) => p.id))} className="self-start">
            {busy ? "Working…" : `Move ${pieces.length} to Raw takes`}
          </Button>
          <details>
            <summary className={cx("inline-flex min-h-11 cursor-pointer items-center rounded-ds-sm text-[14px] font-semibold text-ds-accent-fg", FOCUS)}>Which ones?</summary>
            <ul className="flex max-h-60 flex-col gap-0.5 overflow-y-auto text-[13px] text-ds-muted">
              {pieces.map((p) => (
                <li key={p.id} className="[overflow-wrap:anywhere]">
                  {p.label}
                </li>
              ))}
            </ul>
          </details>
        </Card>
      ) : null}

      {note ? <UndoNote key={note.text + cards.length} note={note} onDone={() => setNote(null)} onDismiss={() => setNote(null)} /> : null}
      {error ? (
        <InlineNotice tone="danger" live>
          {error}
        </InlineNotice>
      ) : null}

      {card ? (
        <Card as="div" bodyClassName="gap-4">
          <div className="flex flex-col gap-1.5">
            <p role="status" className="ds-num text-[14px] text-ds-muted">
              {cards.length} left of {data.total}
            </p>
            <ProgressBar value={data.total ? done / data.total : 1} label={`${done} of ${data.total} done`} />
          </div>
          <video
            key={card.mediaId}
            controls
            playsInline
            preload="metadata"
            poster={card.hasPoster ? posterSrc(card.mediaId) : undefined}
            aria-label={`${card.label} preview`}
            src={`/app/media/clip/${encodeURIComponent(card.mediaId)}`}
            className="mx-auto aspect-[9/16] max-h-[46dvh] rounded-ds-sm bg-ds-raised object-contain"
          />
          <div className="min-w-0">
            <h2 className="text-[17px] font-semibold leading-tight text-ds-text [overflow-wrap:anywhere]">{card.label}</h2>
            <p className="ds-num mt-0.5 text-[14px] text-ds-muted">{[durationText(card.durationS), shortDate(card.at, timeZone)].filter(Boolean).join(" · ")}</p>
            {card.note ? <p className="mt-1 text-[14px] text-ds-muted">Claude saw: {card.note}</p> : null}
          </div>
          <div className="grid grid-cols-2 gap-2">
            <Button size="lg" disabled={busy} onClick={() => setAsking(true)}>
              Make an edit
            </Button>
            <Button size="lg" variant="outline" disabled={busy} onClick={() => raw([card.mediaId])}>
              Raw take
            </Button>
            <Button size="lg" variant="outline" disabled={busy} onClick={() => keep(card)}>
              Keep
            </Button>
            <Button size="lg" variant="outline" disabled={busy} onClick={() => archive(card)}>
              Archive
            </Button>
          </div>
          {cards.length > 1 ? (
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => later(card)} className="self-center">
              Later
            </Button>
          ) : null}
          <p className="ds-helper">Raw take: something to cut from. Keep: finished, may go out as it is. Archive: shouldn&rsquo;t be posted or used.</p>
          <Sheet open={asking} onClose={() => setAsking(false)} title="Make an edit with this">
            <AskForm
              key={card.mediaId}
              clipIds={[card.mediaId]}
              live={asking}
              onSent={(text) => {
                setAsking(false);
                leave([card.mediaId], text);
              }}
            />
          </Sheet>
        </Card>
      ) : (
        <Card as="div">
          <EmptyState
            icon="check"
            title="Ready is clean"
            body="Everything in there is a finished video you kept."
            action={
              <ButtonLink href="/library" variant="outline" size="sm">
                Open the library
              </ButtonLink>
            }
          />
        </Card>
      )}
    </div>
  );
}
