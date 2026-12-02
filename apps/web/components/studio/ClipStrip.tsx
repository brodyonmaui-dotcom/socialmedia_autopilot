"use client";
import { memo, useEffect, useState } from "react";
import { Button, cx, FOCUS, Icon, Select, Thumb } from "../ui/index.js";
import { SPEEDS, type Speed } from "../../lib/studio/edl-types.js";
import { clipLen, fmtTime, LIMITS, type Action, type EClip } from "../../lib/studio/editor-state.js";
import { isPending, secLabel, trimButtons, trimStatus, wholeClip, type TrimRange } from "../../lib/studio/trim.js";
import { SecField } from "./parts.js";
import { TrimBar } from "./TrimBar.js";

/**
 * The clips in this video, in order (under the timeline). Tap one to select it (tap again to deselect); the last
 * tile adds clips. Drag to reorder with a mouse; the inspector's arrows do it by touch and keyboard.
 */
export const ClipList = memo(function ClipList({ clips, selected, onSelect, onAdd, dispatch }: { clips: EClip[]; selected: string | null; onSelect: (uid: string | null) => void; onAdd: () => void; dispatch: (a: Action) => void }) {
  const [drag, setDrag] = useState<string | null>(null);
  const full = clips.length >= LIMITS.maxClips;
  return (
    <section aria-labelledby="studio-clips-h" className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between gap-3">
        <h2 id="studio-clips-h" className="text-[13px] font-semibold text-ds-text">Clips in this video</h2>
        <span className="ds-num text-[13px] text-ds-muted">{clips.length} of {LIMITS.maxClips}</span>
      </div>
      <ul className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1 pt-1" aria-label="Clips in order">
        {clips.map((c, k) => {
          const on = c.uid === selected;
          return (
            <li
              key={c.uid}
              draggable
              onDragStart={() => setDrag(c.uid)}
              onDragOver={(e) => e.preventDefault()}
              onDrop={() => {
                if (drag) dispatch({ type: "moveClip", uid: drag, to: k });
                setDrag(null);
              }}
              className="shrink-0"
            >
              <button
                type="button"
                onClick={() => onSelect(on ? null : c.uid)}
                aria-pressed={on}
                aria-label={`Clip ${k + 1}, ${c.name}, ${secLabel(clipLen(c))}${c.speed !== 1 ? ` at ${c.speed}x` : ""}`}
                className={cx("flex w-[76px] flex-col gap-1 rounded-ds-sm border-2 p-1 text-left transition-colors duration-[var(--ds-dur)] ease-ds", FOCUS, on ? "border-ds-accent bg-ds-card" : "border-transparent hover:bg-ds-raised")}
              >
                <Thumb mediaId={c.mediaId} alt="" className="w-full" duration={fmtTime(clipLen(c))} />
                <span className="ds-num flex items-center justify-between text-[12px]">
                  <span className={cx("font-semibold", on ? "text-ds-accent-fg" : "text-ds-text")}>{k + 1}</span>
                  {c.speed !== 1 ? <span className="text-ds-muted">{c.speed}x</span> : null}
                </span>
              </button>
            </li>
          );
        })}
        <li className="shrink-0">
          <button
            type="button"
            onClick={onAdd}
            disabled={full}
            className={cx("flex aspect-[9/16] w-[76px] flex-col items-center justify-center gap-1 rounded-ds-sm border border-dashed border-ds-line-strong text-[13px] font-semibold text-ds-text hover:bg-ds-raised disabled:cursor-not-allowed disabled:opacity-50", FOCUS)}
          >
            <Icon name="plus" size={20} />
            Add clips
          </button>
        </li>
      </ul>
    </section>
  );
});

/**
 * The selected clip only: trim (drag the handles, then Trim to apply or Reset for the whole clip), exact times,
 * speed, split at the playhead, move, remove. Keyed by the clip's uid, so a pending range never leaks to another clip.
 */
export const ClipInspector = memo(function ClipInspector({ clip, index, count, canSplit, onSplit, onClose, dispatch }: { clip: EClip; index: number; count: number; canSplit: boolean; onSplit: () => void; onClose: () => void; dispatch: (a: Action) => void }) {
  const applied: TrimRange = { inS: clip.inS, outS: clip.outS };
  const [draft, setDraft] = useState<TrimRange>(applied);
  // The applied cut changed from elsewhere (a split, a restore): follow it.
  useEffect(() => { setDraft({ inS: clip.inS, outS: clip.outS }); }, [clip.inS, clip.outS]);
  const pending = isPending(draft, applied);
  const can = trimButtons(draft, applied, clip.durationS);
  const label = `Clip ${index + 1}`;
  const setIn = (v: number) => setDraft((d) => ({ inS: Math.max(0, Math.min(v, d.outS - LIMITS.minClipS)), outS: d.outS }));
  const setOut = (v: number) => setDraft((d) => ({ inS: d.inS, outS: Math.min(clip.durationS, Math.max(v, d.inS + LIMITS.minClipS)) }));
  return (
    <section aria-label={`${label} settings`} className="flex flex-col gap-4 rounded-ds-lg border border-ds-line bg-ds-card p-4 lg:p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="ds-heading text-ds-text">{label}</h2>
          <p className="mt-1 truncate text-[13px] text-ds-muted">{clip.name} · {secLabel(clip.durationS)} source</p>
        </div>
        <Button variant="icon" aria-label="Close clip settings" onClick={onClose}><Icon name="x" size={18} /></Button>
      </div>

      <div className="flex flex-col gap-2">
        <TrimBar mediaId={clip.mediaId} durationS={clip.durationS} inS={draft.inS} outS={draft.outS} pending={pending} onChange={setDraft} label={`${label} trim`} />
        <p className={cx("text-[13px]", pending ? "font-semibold text-ds-accent-fg" : "text-ds-muted")} role="status">{trimStatus(draft, applied, clip.durationS)}</p>
        <div className="flex flex-wrap gap-2">
          <Button disabled={!can.trim} onClick={() => dispatch({ type: "trim", uid: clip.uid, inS: draft.inS, outS: draft.outS })}>Trim</Button>
          <Button variant="outline" disabled={!can.reset} onClick={() => { const w = wholeClip(clip.durationS); setDraft(w); dispatch({ type: "trim", uid: clip.uid, inS: w.inS, outS: w.outS }); }}>Reset</Button>
          {can.cancel ? <Button variant="ghost" onClick={() => setDraft(applied)}>Cancel</Button> : null}
        </div>
        <details className="group border-t border-ds-line">
          <summary className={cx("flex min-h-11 cursor-pointer list-none items-center gap-2 text-[14px] text-ds-text [&::-webkit-details-marker]:hidden", FOCUS)}>
            Exact times
            <Icon name="chevronDown" size={16} className="ml-auto text-ds-muted transition-transform duration-[var(--ds-dur)] ease-ds group-open:rotate-180" />
          </summary>
          <div className="grid grid-cols-2 gap-x-3 pb-2">
            <SecField label="Start (s)" value={draft.inS} max={clip.durationS} onChange={setIn} />
            <SecField label="End (s)" value={draft.outS} max={clip.durationS} onChange={setOut} />
          </div>
        </details>
      </div>

      <div className="grid grid-cols-2 gap-3 border-t border-ds-line pt-4">
        <Select label="Speed" value={String(clip.speed)} onChange={(e) => dispatch({ type: "speed", uid: clip.uid, speed: Number(e.target.value) as Speed })}>
          {SPEEDS.map((s) => <option key={s} value={s}>{s}x</option>)}
        </Select>
        <div className="flex flex-col gap-1">
          <span className="text-[13px] font-semibold text-ds-text">Order</span>
          <div className="flex gap-2">
            <Button variant="icon" aria-label="Move earlier" disabled={index === 0} onClick={() => dispatch({ type: "moveClip", uid: clip.uid, to: index - 1 })}><Icon name="chevronLeft" size={18} /></Button>
            <Button variant="icon" aria-label="Move later" disabled={index === count - 1} onClick={() => dispatch({ type: "moveClip", uid: clip.uid, to: index + 1 })}><Icon name="chevronRight" size={18} /></Button>
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 border-t border-ds-line pt-4">
        <Button variant="outline" size="sm" disabled={!canSplit} onClick={onSplit}>Split at playhead</Button>
        <Button variant="ghost" size="sm" tone="danger" onClick={() => dispatch({ type: "removeClip", uid: clip.uid })}>Remove clip</Button>
        {!canSplit ? <p className="w-full text-[13px] text-ds-muted">To split, move the playhead inside this clip.</p> : null}
      </div>
    </section>
  );
});
