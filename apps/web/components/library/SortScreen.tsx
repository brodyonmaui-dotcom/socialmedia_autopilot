"use client";

import { useReducer, useState } from "react";
import { fileAwayAction, setVideoTypeAction, unfileAction } from "../../app/library/sort-actions.js";
import { counterText, FILE_LABEL, FILE_TO, initSort, metaLine, nextType, playLabel, preticked, selectedText, sortReducer, TYPE_CHOICES, undoText, type FileTo, type SortCardView } from "../../lib/library/sort-view.js";
import { SetTypeButton, TypeNote, type TypeApplied } from "./SetTypeButton.js";
import { Button, ButtonLink, CHOICE_BOX, ChipButton, cx, EmptyState, FOCUS, Icon, posterSrc, Thumb } from "../ui/index.js";

const FAILED = "Couldn't reach the server. Nothing was changed.";

/** The poster with a play button; a tap swaps it for the clip (the session-guarded route, nothing loads until then). */
function Player({ c }: { c: SortCardView }) {
  const [playing, setPlaying] = useState(false);
  const size = "w-[112px] shrink-0 sm:w-[128px]";
  if (playing) {
    return (
      <video
        controls
        autoPlay
        playsInline
        aria-label={`${c.label} preview`}
        poster={c.hasPoster ? posterSrc(c.mediaId) : undefined}
        src={`/app/media/clip/${encodeURIComponent(c.mediaId)}`}
        onError={() => setPlaying(false)}
        className={cx("aspect-[9/16] rounded-ds-sm bg-ds-raised object-cover", size)}
      />
    );
  }
  return (
    <button type="button" onClick={() => setPlaying(true)} aria-label={playLabel(c)} className={cx("relative block rounded-ds-sm", size, FOCUS)}>
      <Thumb mediaId={c.hasPoster ? c.mediaId : null} alt="" duration={c.length} className="w-full" />
      <span className="absolute inset-0 flex items-center justify-center">
        <span className="flex size-11 items-center justify-center rounded-ds-sm bg-ds-invert/80 text-ds-on-invert">
          <Icon name="play" size={20} />
        </span>
      </span>
    </button>
  );
}

function Card({
  c,
  selecting,
  checked,
  onToggle,
  onFile,
  onType,
}: {
  c: SortCardView;
  selecting: boolean;
  checked: boolean;
  onToggle: (on: boolean) => void;
  onFile: (to: FileTo) => void;
  onType: (t: SortCardView["videoType"]) => void;
}) {
  return (
    <li id={`clip-${c.mediaId}`} className={cx("flex min-w-0 flex-col gap-3 rounded-ds-lg border bg-ds-card p-3", checked ? "border-ds-accent ring-2 ring-ds-accent" : "border-ds-line")}>
      <div className="flex gap-3">
        <Player c={c} />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          {selecting ? (
            <label className="-mt-1 mb-1 flex min-h-11 cursor-pointer items-center gap-3 text-[15px] font-semibold text-ds-text">
              <span className="relative inline-flex size-[22px] shrink-0">
                <input type="checkbox" checked={checked} onChange={(e) => onToggle(e.target.checked)} aria-label={`Select ${c.label}`} className={CHOICE_BOX} />
                <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" className="pointer-events-none absolute inset-0 m-auto size-4 text-ds-on-invert opacity-0 peer-checked:opacity-100" fill="none" stroke="currentColor" strokeWidth={3}>
                  <path d="M5 12.5 10 17 19 7" />
                </svg>
              </span>
              Select
            </label>
          ) : null}
          <h2 className="min-w-0 break-words text-[17px] font-semibold leading-tight text-ds-text [overflow-wrap:anywhere]">{c.label}</h2>
          <p className="ds-num text-[14px] text-ds-muted">{metaLine(c)}</p>
          {c.folder ? <p className="min-w-0 truncate text-[14px] text-ds-muted">Folder: {c.folder}</p> : null}
          {c.hint ? (
            <p className="flex items-start gap-1.5 text-[14px] leading-snug text-ds-accent-fg">
              <Icon name="check" size={16} className="mt-0.5 shrink-0" />
              <span>
                {c.hint.text}.{" "}
                <a href={c.hint.href} target="_blank" rel="noopener noreferrer" className={cx("inline-flex min-h-11 items-center rounded-ds-sm font-semibold underline underline-offset-2 lg:min-h-8", FOCUS)}>
                  Open the post
                  <span className="sr-only"> (opens in a new tab)</span>
                </a>
              </span>
            </p>
          ) : null}
        </div>
      </div>
      <div role="group" aria-label={`Type of ${c.label}`} className="grid grid-cols-4 gap-2">
        {TYPE_CHOICES.map((t) => (
          <ChipButton key={t.value} pressed={c.videoType === t.value} onClick={() => onType(nextType(c.videoType, t.value))} className="px-1">
            {t.label}
          </ChipButton>
        ))}
      </div>
      {selecting ? null : (
        <div className="grid grid-cols-3 gap-2">
          {FILE_TO.map((to) => (
            <Button key={to} size="lg" variant={c.hint && to === "posted" ? "solid" : "outline"} onClick={() => onFile(to)} aria-label={`${FILE_LABEL[to]}: ${c.label}`}>
              {FILE_LABEL[to]}
            </Button>
          ))}
        </div>
      )}
    </li>
  );
}

/**
 * Sort your library: one big card per unsorted clip. A tap on Posted already / Ready to post / Archive files the clip, the
 * card leaves at once (optimistic) and comes back with the reason if the server refuses; the last tap can be undone.
 * Select mode adds a checkbox per card and a sticky bar with the same three buttons for many clips at once.
 */
export function SortScreen({ cards, total }: { cards: SortCardView[]; total: number }) {
  const [s, dispatch] = useReducer(sortReducer, undefined, () => initSort(cards, total));
  const [typeNote, setTypeNote] = useState<TypeApplied | null>(null);
  const [onlyUntyped, setOnlyUntyped] = useState(false);
  const [undoing, setUndoing] = useState(false);

  async function file(ids: string[], to: FileTo) {
    if (ids.length === 0) return;
    dispatch({ type: "file", ids });
    try {
      const r = await fileAwayAction(ids, to);
      dispatch(r.ok ? { type: "filed", ids, to, refused: r.refused } : { type: "failed", ids, reason: r.reason });
    } catch {
      dispatch({ type: "failed", ids, reason: FAILED });
    }
  }

  async function undo(ids: string[]) {
    setUndoing(true);
    try {
      const r = await unfileAction(ids);
      dispatch(r.ok ? { type: "undone", ids, refused: r.refused } : { type: "undoFailed", reason: r.reason });
    } catch {
      dispatch({ type: "undoFailed", reason: FAILED });
    } finally {
      setUndoing(false);
    }
  }

  async function setType(id: string, videoType: SortCardView["videoType"], previous: SortCardView["videoType"]) {
    dispatch({ type: "type", id, videoType });
    try {
      const r = await setVideoTypeAction([id], videoType ?? "");
      if (!r.ok) throw new Error(r.reason);
    } catch {
      dispatch({ type: "type", id, videoType: previous });
      dispatch({ type: "undoFailed", reason: "Couldn't save the type. Try again." });
    }
  }

  const shown = onlyUntyped ? s.cards.filter((c) => !c.videoType) : s.cards;
  const untyped = s.cards.filter((c) => !c.videoType).length;
  const pre = preticked(s.cards);
  const n = s.selected.length;
  const notice = s.notice;
  const barOpen = s.selecting || notice !== null || typeNote !== null;

  return (
    <div className={barOpen ? "pb-44" : "pb-8"}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 lg:mb-4">
        <p role="status" aria-live="polite" className="ds-num text-[17px] font-semibold text-ds-text">
          {counterText(s.remaining)}
        </p>
        {s.cards.length > 0 ? (
          <Button variant="outline" size="sm" aria-pressed={s.selecting} onClick={() => dispatch({ type: "selecting", on: !s.selecting })}>
            {s.selecting ? "Done selecting" : "Select"}
          </Button>
        ) : null}
      </div>
      {s.cards.length > 0 ? (
        <div className="mb-3 flex flex-wrap items-center gap-2 lg:mb-4">
          <ChipButton pressed={onlyUntyped} onClick={() => setOnlyUntyped((v) => !v)}>
            No type <span className="ds-num ml-1 text-ds-muted">{untyped}</span>
          </ChipButton>
        </div>
      ) : null}
      {s.selecting && s.cards.length > 0 ? (
        <div className="mb-3 flex flex-wrap gap-2 lg:mb-4">
          {pre.length > 0 ? (
            <Button variant="outline" size="sm" onClick={() => dispatch({ type: "selectIds", ids: pre })}>
              Select all pre-ticked ({pre.length})
            </Button>
          ) : null}
          <Button variant="outline" size="sm" onClick={() => dispatch({ type: "selectIds", ids: shown.map((c) => c.mediaId) })}>
            {onlyUntyped ? `Select all with no type (${shown.length})` : "Select all on this page"}
          </Button>
          {n > 0 ? (
            <Button variant="ghost" size="sm" onClick={() => dispatch({ type: "clearSelection" })}>
              Clear
            </Button>
          ) : null}
        </div>
      ) : null}

      {s.cards.length > 0 ? (
        <ul aria-label="Clips to sort" className="grid grid-cols-1 gap-3 lg:grid-cols-2 lg:gap-4 xl:grid-cols-3">
          {shown.map((c) => (
            <Card
              key={c.mediaId}
              c={c}
              selecting={s.selecting}
              checked={s.selected.includes(c.mediaId)}
              onToggle={(on) => dispatch({ type: "select", id: c.mediaId, on })}
              onFile={(to) => void file([c.mediaId], to)}
              onType={(t) => void setType(c.mediaId, t, c.videoType)}
            />
          ))}
        </ul>
      ) : (
        <div className="rounded-ds-lg border border-ds-line bg-ds-card">
          {s.remaining > 0 ? (
            <EmptyState
              icon="film"
              title="That's this page"
              body={`${s.remaining} more ${s.remaining === 1 ? "clip is" : "clips are"} waiting.`}
              action={
                <ButtonLink href={`/library/sort?r=${Math.floor(Date.now() / 1000)}`} variant="solid">
                  Show the next clips
                </ButtonLink>
              }
            />
          ) : (
            <EmptyState
              icon="check"
              title="Everything is sorted"
              body="New uploads show up here until you file them."
              action={
                <ButtonLink href="/library" variant="outline" size="sm">
                  Open the library
                </ButtonLink>
              }
            />
          )}
        </div>
      )}

      {barOpen ? (
        <div className="pointer-events-none fixed inset-x-0 bottom-0 z-30 flex flex-col gap-2 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          {typeNote ? (
            <div className="mx-auto w-full max-w-[var(--ds-max)] px-[var(--ds-gutter)]">
              <TypeNote
                note={typeNote}
                onDismiss={() => setTypeNote(null)}
                onDone={() => {
                  for (const p of typeNote.previous) dispatch({ type: "type", id: p.mediaId, videoType: p.type });
                  setTypeNote(null);
                }}
              />
            </div>
          ) : null}
          {notice ? (
            <div className="mx-auto w-full max-w-[var(--ds-max)] px-[var(--ds-gutter)]">
              <div
                role={notice.kind === "error" ? "alert" : "status"}
                className="pointer-events-auto flex min-h-14 flex-wrap items-center gap-x-3 gap-y-1 rounded-ds-lg border border-ds-line-strong bg-ds-card px-4 py-2 shadow-ds-pop"
              >
                <Icon name={notice.kind === "error" ? "alert" : "check"} size={18} className={cx("shrink-0", notice.kind === "error" ? "text-ds-warn" : "text-ds-accent-fg")} />
                <p className="min-w-0 flex-1 basis-40 text-[15px] text-ds-text">{notice.kind === "undo" ? undoText(notice.ids.length, notice.to) : notice.text}</p>
                {notice.kind === "undo" ? (
                  <Button variant="outline" size="sm" disabled={undoing} onClick={() => void undo(notice.ids)}>
                    Undo
                  </Button>
                ) : null}
                <Button variant="icon" aria-label="Dismiss" onClick={() => dispatch({ type: "dismiss" })}>
                  <Icon name="x" size={18} />
                </Button>
              </div>
            </div>
          ) : null}
          {s.selecting ? (
            <div className="pointer-events-auto border-t border-ds-line bg-ds-card pt-3 shadow-ds-pop">
              <div className="mx-auto flex w-full max-w-[var(--ds-max)] flex-col gap-2 px-[var(--ds-gutter)]">
                <p role="status" aria-live="polite" className="ds-num text-[15px] font-semibold text-ds-text">
                  {selectedText(n)}
                </p>
                <div>
                  <SetTypeButton
                    ids={[...s.selected]}
                    size="md"
                    onApplied={(a) => {
                      for (const id of a.ids) dispatch({ type: "type", id, videoType: a.type === "" ? null : a.type });
                      setTypeNote(a);
                    }}
                  />
                </div>
                <div className="grid grid-cols-3 gap-2 lg:max-w-xl">
                  {FILE_TO.map((to) => (
                    <Button key={to} size="lg" variant="outline" disabled={n === 0} onClick={() => void file([...s.selected], to)}>
                      {FILE_LABEL[to]}
                    </Button>
                  ))}
                </div>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
