"use client";
import { useRef, useState, type KeyboardEvent, type PointerEvent as RPointerEvent } from "react";
import { cx, FOCUS, Icon, posterSrc } from "../ui/index.js";
import { fmtTime, LIMITS, type EClip, type ESound, type EText } from "../../lib/studio/editor-state.js";
import { clipAt, keySeek, segments, trackTime } from "../../lib/studio/player.js";
import { PlayButton } from "./parts.js";

/** A pointer that moved less than this between down and up is a tap (select the clip under it), not a scrub. */
const TAP_PX = 6;

/**
 * THE timeline: one track for the whole edit (each clip a proportional segment with its poster), one playhead.
 * Press anywhere on it and drag to scrub (pointer capture + touch-action none, so a thumb works on iPhone);
 * a tap also selects the clip under it. It is a focusable slider: arrows ±0.1 s (Shift ±1 s), Home/End, Space
 * plays/pauses. Under it: when texts show and the sound lane. Play/pause and the counters sit above it.
 */
export function Timeline({ clips, texts, sound, total, maxS = LIMITS.maxS, t, playing, selected, onTogglePlay, onScrubStart, onScrub, onScrubEnd, onSeek, onSelect }: {
  clips: EClip[];
  texts: EText[];
  sound: ESound | null;
  total: number;
  /** Longest allowed (90 s; 180 s for a kept take). */
  maxS?: number;
  t: number;
  playing: boolean;
  selected: string | null;
  onTogglePlay: () => void;
  onScrubStart: () => void;
  onScrub: (t: number) => void;
  onScrubEnd: () => void;
  onSeek: (t: number) => void;
  onSelect: (uid: string) => void;
}) {
  const track = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; x0: number; moved: boolean } | null>(null);
  const [active, setActive] = useState(false);
  const segs = segments(clips);
  const pct = (s: number) => (total > 0 ? Math.min(100, Math.max(0, (s / total) * 100)) : 0);
  const bad = total > 0 && (total < LIMITS.minS || total > maxS);
  const timeAt = (x: number) => {
    const r = track.current?.getBoundingClientRect();
    return r ? trackTime(x, r.left, r.width, total) : 0;
  };

  function down(e: RPointerEvent<HTMLDivElement>) {
    if (total <= 0 || (e.pointerType === "mouse" && e.button !== 0)) return;
    e.preventDefault();
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* synthetic events */ }
    e.currentTarget.focus({ preventScroll: true });
    drag.current = { id: e.pointerId, x0: e.clientX, moved: false };
    setActive(true);
    onScrubStart();
    onScrub(timeAt(e.clientX));
  }
  function move(e: RPointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    if (Math.abs(e.clientX - d.x0) > TAP_PX) d.moved = true;
    onScrub(timeAt(e.clientX));
  }
  function up(e: RPointerEvent<HTMLDivElement>, cancelled: boolean) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = null;
    setActive(false);
    if (!cancelled && !d.moved) {
      const uid = clipAt(clips, timeAt(e.clientX));
      if (uid) onSelect(uid);
    }
    onScrubEnd();
  }
  function key(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === " " || e.key === "Enter") {
      e.preventDefault();
      onTogglePlay();
      return;
    }
    const n = keySeek(e.key, e.shiftKey, t, total);
    if (n == null) return;
    e.preventDefault();
    onSeek(n);
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-3">
        <p className="ds-num text-[14px] text-ds-text" aria-live="off">
          <span className="font-semibold">{fmtTime(t)}</span>
          <span className="text-ds-muted"> / {fmtTime(total)}</span>
        </p>
        <PlayButton playing={playing} disabled={total === 0} onClick={onTogglePlay} />
        <p className={cx("ds-num flex items-center justify-end gap-1.5 text-right text-[13px]", bad ? "font-semibold text-ds-warn" : "text-ds-muted")}>
          {bad ? <Icon name="alert" size={16} className="shrink-0" /> : null}
          {bad ? `Needs ${LIMITS.minS}–${maxS} s` : `${clips.length} ${clips.length === 1 ? "clip" : "clips"}`}
        </p>
      </div>

      <div
        ref={track}
        role="slider"
        tabIndex={total > 0 ? 0 : -1}
        aria-label="Playhead"
        aria-valuemin={0}
        aria-valuemax={Math.round(total * 10) / 10}
        aria-valuenow={Math.round(t * 10) / 10}
        aria-valuetext={`${fmtTime(t)} of ${fmtTime(total)}`}
        aria-disabled={total === 0 || undefined}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={(e) => up(e, false)}
        onPointerCancel={(e) => up(e, true)}
        onLostPointerCapture={(e) => up(e, true)}
        onKeyDown={key}
        style={{ touchAction: "none" }}
        className={cx("relative select-none rounded-ds-sm", total > 0 ? "cursor-ew-resize" : "cursor-default", FOCUS)}
      >
        <div className="relative h-16 overflow-hidden rounded-ds-sm border border-ds-line bg-ds-raised">
          {segs.length === 0 ? <span className="absolute inset-0 grid place-items-center text-[13px] text-ds-muted">The timeline fills as you add clips.</span> : null}
          {segs.map((s) => {
            const c = clips[s.index]!;
            const on = c.uid === selected;
            return (
              <div key={s.uid} className="absolute inset-y-0 overflow-hidden border-r border-ds-card last:border-r-0" style={{ left: `${s.startPct}%`, width: `${s.widthPct}%` }} aria-hidden>
                {/* eslint-disable-next-line @next/next/no-img-element -- session-guarded poster; hidden when missing */}
                <img src={posterSrc(c.mediaId)} alt="" draggable={false} className="pointer-events-none size-full object-cover opacity-90" onError={(e) => { e.currentTarget.style.visibility = "hidden"; }} />
                <span className={cx("ds-num absolute left-1 top-1 rounded-ds-xs px-1 text-[11px] font-semibold leading-4", on ? "bg-ds-accent text-ds-ink" : "bg-ds-card text-ds-text")}>{s.index + 1}</span>
                {on ? <span className="pointer-events-none absolute inset-0 border-2 border-ds-accent" /> : null}
              </div>
            );
          })}
        </div>
        {total > 0 ? (
          <div aria-hidden className="pointer-events-none absolute -bottom-1 -top-1 w-0" style={{ left: `${pct(t)}%` }}>
            <span className={cx("absolute inset-y-0 -left-[2px] w-1 border-x border-ds-card bg-ds-text")} />
            <span className={cx("absolute -left-[7px] -top-1 size-[14px] rounded-full border-2 border-ds-card bg-ds-text transition-transform duration-[var(--ds-dur)] ease-ds", active && "scale-125")} />
          </div>
        ) : null}
      </div>

      {texts.some((x) => x.text.trim()) || sound ? (
        <div className="flex flex-col gap-1" aria-hidden>
          {texts.some((x) => x.text.trim()) ? (
            <div className="relative h-2">
              {texts.filter((x) => x.text.trim()).map((x) => (
                <span key={x.uid} className="absolute inset-y-0 rounded-ds-xs bg-ds-line-strong" style={{ left: `${pct(x.startS)}%`, width: `${Math.max(1, pct(Math.min(x.endS, total)) - pct(x.startS))}%` }} />
              ))}
            </div>
          ) : null}
          {sound ? (
            <div className="flex h-6 items-center gap-1.5 overflow-hidden rounded-ds-xs bg-ds-accent/15 px-2 text-[12px] font-semibold text-ds-text">
              <span className="block size-1.5 shrink-0 rounded-full bg-ds-accent" />
              <span className="truncate">{sound.name}</span>
              <span className="ds-num ml-auto shrink-0 text-ds-muted">{Math.round(sound.volume * 100)}%</span>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
