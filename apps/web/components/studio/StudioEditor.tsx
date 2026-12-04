"use client";
import Link from "next/link";
import { memo, useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { queueStudioRenderAction } from "../../app/studio/actions.js";
import { Button, Chip, cx, Icon, InlineNotice, SegmentBar, SegmentButton } from "../ui/index.js";
import { clipLen, clipStart, fmtTime, initialState, LIMITS, maxSecondsOf, maxTextsOf, nextUid, problems, reducer, restore, toEdl, type Action, type EditorState, type EText } from "../../lib/studio/editor-state.js";
import { canSplit, clipsKey, editLength, initialPlayer, playerReducer } from "../../lib/studio/player.js";
import { isFinished, parseStatus, POLL_MS, statusLabel, type StatusRow } from "../../lib/studio/status.js";
import type { StudioClip, StudioSound } from "../../lib/studio/types.js";
import { ClipPicker } from "./ClipPicker.js";
import { ClipInspector, ClipList } from "./ClipStrip.js";
import { ExportDialog } from "./ExportDialog.js";
import { PreviewPlayer, useFixedVolume, type PreviewHandle } from "./PreviewPlayer.js";
import { SoundPanel } from "./SoundPanel.js";
import { TextPanel } from "./TextPanel.js";
import { Timeline } from "./Timeline.js";

const KEY = "studio-project-v1";
/** An auto edit opened from Review keeps its own autosave, so it never overwrites your own project. */
const keyFor = (from?: string) => (from ? `studio-from-${from}` : KEY);
type Panel = "clips" | "text" | "sound" | "look";
const PANELS: Array<[Panel, string]> = [["clips", "Clips"], ["text", "Text"], ["sound", "Sound"], ["look", "Look"]];

/**
 * The Studio. Stage (left on desktop, top on phones): the preview, biggest and centred; the one timeline under it;
 * the clips in this video; the selected clip's trim and speed. Panel (right sidebar on desktop, below on phones):
 * Clips / Text / Sound / Look, then Export. Two reducers: the project (lib/studio/editor-state) and playback
 * (lib/studio/player); the media elements only follow the playback state.
 */
export function StudioEditor({ clips, sounds, initial, from }: { clips: StudioClip[]; sounds: StudioSound[]; initial?: EditorState; from?: string }) {
  const [state, dispatch] = useReducer(reducer, initial ?? initialState());
  const [pl, pd] = useReducer(playerReducer, undefined, initialPlayer);
  const [selected, setSelected] = useState<string | null>(null);
  const [selText, setSelText] = useState<string | null>(null);
  const [panel, setPanel] = useState<Panel>("clips");
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [soundErr, setSoundErr] = useState<string | null>(null);
  const [job, setJob] = useState<{ id: string; row: StatusRow | null } | null>(null);
  const loadedRef = useRef(false);
  const preview = useRef<PreviewHandle>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const clipsRef = useRef(state.clips);
  clipsRef.current = state.clips;
  const tRef = useRef(pl.t);
  tRef.current = pl.t;
  const fixedVolume = useFixedVolume();

  // Restore after mount (not during render: server and client must match).
  useEffect(() => {
    try {
      // Opened from Review: the auto edit's own EDL is the starting point (a saved autosave of THIS edit wins, so your changes survive a reload).
      const raw = localStorage.getItem(keyFor(from));
      const r = raw ? restore(JSON.parse(raw), new Set(clips.map((c) => c.mediaId)), new Set(sounds.map((s) => s.id))) : null;
      if (r && r.clips.length) { dispatch({ type: "load", state: r }); setSelected(r.clips[0]?.uid ?? null); }
    } catch { /* private mode or corrupt: start fresh */ }
    loadedRef.current = true;
  }, [clips, sounds, from]);
  useEffect(() => {
    if (!loadedRef.current) return;
    try { localStorage.setItem(keyFor(from), JSON.stringify(state)); } catch { /* quota/private mode */ }
  }, [state]);

  // The cut changed (trim, speed, add, remove, reorder, split): keep the playhead's time, re-place the video.
  const key = clipsKey(state.clips);
  useEffect(() => { pd({ type: "sync", clips: clipsRef.current }); }, [key]);

  const total = editLength(state.clips);
  const issues = problems(state);
  const used = useMemo(() => { const m = new Map<string, number>(); for (const c of state.clips) m.set(c.mediaId, (m.get(c.mediaId) ?? 0) + 1); return m; }, [state.clips]);
  const sel = selected && state.clips.some((c) => c.uid === selected) ? selected : null;
  const selIndex = sel ? state.clips.findIndex((c) => c.uid === sel) : -1;
  const selClip = selIndex >= 0 ? state.clips[selIndex]! : null;

  // Poll the render every 5 s until it finishes.
  useEffect(() => {
    if (!job || isFinished(job.row?.status ?? null)) return;
    let live = true;
    const poll = async () => {
      try {
        const res = await fetch(`/app/studio/status?ids=${encodeURIComponent(job.id)}`, { cache: "no-store" });
        const row = res.ok ? parseStatus(await res.json(), job.id) : null;
        if (live && row) setJob({ id: job.id, row });
      } catch { /* try again next tick */ }
    };
    const h = setInterval(poll, POLL_MS);
    void poll();
    return () => { live = false; clearInterval(h); };
  }, [job?.id, job?.row?.status]); // eslint-disable-line react-hooks/exhaustive-deps

  async function send() {
    setBusy(true);
    setErr(null);
    try {
      const r = await queueStudioRenderAction(JSON.stringify(toEdl(state)));
      if (r.ok) { setConfirm(false); setJob({ id: r.editId, row: { id: r.editId, status: "queued" } }); }
      else setErr(r.error);
    } catch { setErr("Couldn't queue the render. Try again."); }
    setBusy(false);
  }

  // Stable callbacks (latest values through refs), so the memoised panels don't re-render on every playhead tick.
  const plRef = useRef(pl);
  plRef.current = pl;
  const stateRef = useRef(state);
  stateRef.current = state;
  const togglePlay = useCallback(() => {
    preview.current?.prime(!plRef.current.playing); // inside the tap: iOS only starts media from a user gesture
    pd({ type: "toggle", clips: clipsRef.current });
  }, []);
  const seek = useCallback((t: number) => pd({ type: "seek", t, clips: clipsRef.current }), []);
  const scrubStart = useCallback(() => pd({ type: "scrubStart" }), []);
  const scrubEnd = useCallback(() => pd({ type: "scrubEnd", clips: clipsRef.current }), []);
  const selectClip = useCallback((uid: string | null) => {
    setSelected(uid);
    const cs = clipsRef.current;
    const i = uid ? cs.findIndex((c) => c.uid === uid) : -1;
    if (i < 0) return;
    // Show the selected clip: jump to its start unless the playhead is already inside it.
    const start = clipStart(cs, i);
    const t = tRef.current;
    if (t < start || t >= start + clipLen(cs[i]!)) pd({ type: "seek", t: start, clips: cs });
  }, []);
  const selectOnTrack = useCallback((uid: string) => setSelected(uid), []);
  const openClips = useCallback(() => {
    setPanel("clips");
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    requestAnimationFrame(() => panelRef.current?.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "nearest" }));
  }, []);
  const addClip = useCallback((c: StudioClip) => {
    const s = stateRef.current;
    if (s.clips.length < LIMITS.maxClips) setSelected(nextUid(s, "c"));
    dispatch({ type: "addClip", mediaId: c.mediaId, name: c.name, durationS: c.durationS });
  }, []);
  const getT = useCallback(() => tRef.current, []);
  const closeInspector = useCallback(() => setSelected(null), []);
  const split = useCallback(() => dispatch({ type: "splitAt", t: tRef.current }), []);
  const onSelectText = useCallback((u: string | null) => { setSelText(u); if (u) setPanel("text"); }, []);
  const onPatchText = useCallback((uid: string, patch: Partial<Omit<EText, "uid">>) => dispatch({ type: "editText", uid, patch }), []);

  const jobStatus = job?.row?.status ?? null;
  const splitOk = selClip ? canSplit(state, pl.t, selClip.uid) : false;

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(340px,400px)] lg:items-start lg:gap-8">
      <div className="flex min-w-0 flex-col gap-5">
        <div className="mx-auto aspect-[9/16] h-[min(56svh,540px)] max-w-full lg:h-[min(64svh,640px)]">
          <PreviewPlayer
            state={state}
            player={pl}
            dispatch={pd}
            handle={preview}
            selectedText={selText}
            onSelectText={onSelectText}
            onPatchText={onPatchText}
            onSoundError={setSoundErr}
          />
        </div>
        <Timeline
          clips={state.clips}
          texts={state.texts}
          sound={state.sound}
          total={total}
          maxS={maxSecondsOf(state)}
          t={pl.t}
          playing={pl.playing || pl.resume}
          selected={sel}
          onTogglePlay={togglePlay}
          onScrubStart={scrubStart}
          onScrub={seek}
          onScrubEnd={scrubEnd}
          onSeek={seek}
          onSelect={selectOnTrack}
        />
        {soundErr ? <InlineNotice tone="warn">{soundErr}</InlineNotice> : null}
        <ClipList clips={state.clips} selected={sel} onSelect={selectClip} onAdd={openClips} dispatch={dispatch} />
        {selClip ? (
          <ClipInspector key={selClip.uid} clip={selClip} index={selIndex} count={state.clips.length} canSplit={splitOk} onSplit={split} onClose={closeInspector} dispatch={dispatch} />
        ) : null}
      </div>

      <aside
        ref={panelRef}
        aria-label="Edit panel"
        className="flex min-w-0 scroll-mt-20 flex-col gap-4 rounded-ds-lg border border-ds-line bg-ds-card p-4 lg:sticky lg:top-[calc(var(--ds-topbar-h)+24px)] lg:max-h-[calc(100svh-var(--ds-topbar-h)-48px)] lg:overflow-y-auto lg:p-5"
      >
        <SegmentBar ariaLabel="Editor panels">
          {PANELS.map(([id, label]) => (
            <SegmentButton key={id} type="button" active={panel === id} onClick={() => setPanel(id)}>{label}</SegmentButton>
          ))}
        </SegmentBar>
        {panel === "clips" ? <ClipPicker clips={clips} used={used} full={state.clips.length >= LIMITS.maxClips} onAdd={addClip} /> : null}
        {panel === "text" ? (
          <TextPanelLive
            state={state}
            getT={getT}
            selected={selText}
            onSelect={setSelText}
            dispatch={dispatch}
          />
        ) : null}
        {panel === "sound" ? <SoundPanel sounds={sounds} sound={state.sound} originalVolume={state.originalVolume} fixedVolume={fixedVolume} error={soundErr} dispatch={dispatch} /> : null}
        {panel === "look" ? <LookPanel fit={state.fit} coverS={state.coverS} disabled={total === 0} getT={getT} dispatch={dispatch} /> : null}

        <div className="flex flex-col gap-3 border-t border-ds-line pt-4">
          {issues.length ? <p className="flex items-center gap-2 text-[14px] text-ds-warn"><Icon name="alert" size={16} className="shrink-0" />{issues[0]}</p> : null}
          <Button disabled={issues.length > 0 || (!!job && !isFinished(jobStatus))} onClick={() => { setErr(null); setConfirm(true); }}>Export</Button>
          {job ? (
            <div className="flex flex-col gap-2">
              <div className="flex items-center gap-2" role="status">
                <Chip tone={jobStatus === "failed" ? "danger" : jobStatus === "done" ? "accent" : "neutral"}>{statusLabel(jobStatus ?? "queued")}</Chip>
                {jobStatus === "queued" || jobStatus === "running" ? <span className="text-[13px] text-ds-muted">Checking every 5 seconds.</span> : null}
              </div>
              {jobStatus === "failed" ? <InlineNotice tone="danger">{job.row?.error ?? "The render failed."} Your project is still here.</InlineNotice> : null}
              {jobStatus === "done" ? (
                <InlineNotice live href="/library/upload#ready" linkLabel="Ready to post">
                  Your video is ready.{" "}
                  {job.row?.resultMediaId ? <Link className="font-semibold text-ds-accent-fg underline underline-offset-2" href={`/library?clip=${encodeURIComponent(job.row.resultMediaId)}`}>Open in the library</Link> : null}
                </InlineNotice>
              ) : null}
            </div>
          ) : null}
          <p className="text-[13px] text-ds-muted">The preview is approximate; the export is exact. Nothing is posted from here.</p>
        </div>
      </aside>
      <ExportDialog open={confirm} state={state} busy={busy} error={err} onClose={() => setConfirm(false)} onConfirm={send} />
    </div>
  );
}

/** Text tab: reads the playhead only when a button needs it, so typing doesn't re-render on every tick. */
const TextPanelLive = memo(function TextPanelLive({ state, getT, selected, onSelect, dispatch }: { state: EditorState; getT: () => number; selected: string | null; onSelect: (u: string | null) => void; dispatch: (a: Action) => void }) {
  return (
    <TextPanel
      maxTexts={maxTextsOf(state)}
      texts={state.texts}
      getT={getT}
      selected={selected}
      onSelect={onSelect}
      onAdd={() => { onSelect(nextUid(state, "t")); dispatch({ type: "addText", at: getT() }); }}
      onDuplicate={(u) => { onSelect(nextUid(state, "t")); dispatch({ type: "duplicateText", uid: u }); }}
      dispatch={dispatch}
    />
  );
});

const LookPanel = memo(function LookPanel({ fit, coverS, disabled, getT, dispatch }: { fit: EditorState["fit"]; coverS: number | null; disabled: boolean; getT: () => number; dispatch: (a: Action) => void }) {
  return (
    <div className="flex flex-col gap-3">
      <SegmentBar ariaLabel="Framing">
        <SegmentButton type="button" active={fit === "fill"} onClick={() => dispatch({ type: "fit", fit: "fill" })}>Fill</SegmentButton>
        <SegmentButton type="button" active={fit === "fit"} onClick={() => dispatch({ type: "fit", fit: "fit" })}>Fit</SegmentButton>
      </SegmentBar>
      <p className="text-[13px] text-ds-muted">Fill crops to cover the screen. Fit keeps the whole frame on blurred bars.</p>
      <div className={cx("flex flex-wrap items-center gap-3")}>
        <Button variant="outline" disabled={disabled} onClick={() => dispatch({ type: "cover", t: getT() })}>Use current frame as cover</Button>
        <span className="ds-num text-[13px] text-ds-muted">{coverS == null ? "Cover: first frame" : `Cover at ${fmtTime(coverS)}`}</span>
      </div>
    </div>
  );
});
