"use client";
import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react";
import { cx, Icon, posterSrc } from "../ui/index.js";
import { activeTexts, type EditorState, type EText } from "../../lib/studio/editor-state.js";
import { END_EPS, playFailure, SEEK_SKIP_S, soundDrift, soundPos, type PlayerAction, type PlayerState } from "../../lib/studio/player.js";
import { TextOverlay } from "./TextOverlay.js";

const clipUrl = (id: string) => `/app/media/clip/${encodeURIComponent(id)}`;
const soundUrl = (id: string) => `/app/media/sound/${encodeURIComponent(id)}`;
/** Re-try a play() the browser dropped at most this often (ms). */
const HEAL_MS = 400;
/** Report the playhead about 30 times a second (the end of a clip is still checked every frame). */
const TICK_MS = 30;
/** Sound further than this from where it should be gets re-seeked. */
const SOUND_DRIFT_S = 0.3;

export const CLIP_LOAD_ERROR = "This clip didn't load in the preview. Check the connection, then press play again.";
export const SOUND_LOAD_ERROR = "This sound didn't load in the preview. The export still uses it.";

/** Imperative bits that must run inside the tap itself (iOS only lets media start from a user gesture). */
export interface PreviewHandle { prime: (play: boolean) => void }

/**
 * The preview: ONE always-mounted <video> and ONE always-mounted <audio> that follow the player state machine
 * (lib/studio/player.ts). The parent owns the state; this component only reports what the media does (ticks,
 * clip ends, refusals, load errors) and never decides playback itself, so play/pause can't get stuck:
 * - every `seq` bump moves the video to `target` (src swap when the clip's file changes, else a seek);
 * - a seek that arrives before the metadata is parked and applied on loadedmetadata;
 * - while playing, a play() the browser dropped (a src swap aborts it) is retried;
 * - a load error clears the source, so the next play reloads it.
 */
export function PreviewPlayer({ state, player, dispatch, handle, selectedText, onSelectText, onPatchText, onSoundError }: {
  state: EditorState;
  player: PlayerState;
  dispatch: (a: PlayerAction) => void;
  handle?: Ref<PreviewHandle>;
  selectedText: string | null;
  onSelectText: (uid: string | null) => void;
  onPatchText: (uid: string, patch: Partial<Omit<EText, "uid">>) => void;
  onSoundError?: (message: string | null) => void;
}) {
  const vid = useRef<HTMLVideoElement>(null);
  const aud = useRef<HTMLAudioElement>(null);
  /** mediaId whose file is in the <video> (null = none / failed). */
  const src = useRef<string | null>(null);
  /** uid of the clip the <video> is showing (ticks are tagged with it). */
  const shown = useRef<string | null>(null);
  /** A seek waiting for the metadata of a freshly loaded file. */
  const pending = useRef<number | null>(null);
  /** soundId whose file is in the <audio>. */
  const soundSrc = useRef<string | null>(null);
  /** The browser refused or failed the sound: don't retry every frame (the next Play tap clears it). */
  const soundStop = useRef(false);
  const live = useRef({ state, player, dispatch, onSoundError });
  live.current = { state, player, dispatch, onSoundError };

  const wantsPlay = () => {
    const p = live.current.player;
    return p.playing && !p.scrubbing && p.target != null;
  };

  /** Make the <video>'s paused state match the intent. */
  const reconcileVideo = useCallback(() => {
    const v = vid.current;
    if (!v) return;
    if (wantsPlay() && src.current) {
      if (v.paused && !v.ended) {
        v.play().catch((e: unknown) => {
          const kind = playFailure((e as { name?: string } | null)?.name);
          if (kind === "blocked") live.current.dispatch({ type: "blocked" });
          else if (kind === "error" && src.current) live.current.dispatch({ type: "error", message: CLIP_LOAD_ERROR });
        });
      }
    } else if (!v.paused) v.pause();
  }, []);

  /** Make the <audio> follow the playhead: right file, volume, position (looped like the export), playing or not. */
  const syncSound = useCallback((force: boolean) => {
    const a = aud.current;
    if (!a) return;
    const { state: s, player: p } = live.current;
    const snd = s.sound;
    if (!snd || soundSrc.current !== snd.soundId) {
      if (!a.paused) a.pause();
      return;
    }
    const vol = Math.min(1, Math.max(0, snd.volume));
    if (Math.abs(a.volume - vol) > 0.001) a.volume = vol; // iOS ignores this: the phone's buttons set the level
    a.muted = vol === 0;
    if (!wantsPlay()) {
      if (!a.paused) a.pause();
      return;
    }
    if (a.readyState >= 1) {
      const want = soundPos(snd.offsetS, p.t, a.duration);
      if (force || soundDrift(a.currentTime, want, a.duration) > SOUND_DRIFT_S) {
        try { a.currentTime = want; } catch { /* not seekable yet */ }
      }
    }
    if (a.paused && !soundStop.current) {
      a.play().catch((e: unknown) => {
        if (playFailure((e as { name?: string } | null)?.name) !== "ignore") soundStop.current = true;
      });
    }
  }, []);

  /** Move the <video> to the target: swap the file when the clip's source differs, else seek (tiny seeks skipped). */
  const applyTarget = useCallback(() => {
    const v = vid.current;
    if (!v) return;
    const tg = live.current.player.target;
    if (!tg) {
      shown.current = null;
      pending.current = null;
      if (src.current) {
        v.pause();
        v.removeAttribute("src");
        v.load();
        src.current = null;
      }
      return;
    }
    shown.current = tg.uid;
    v.defaultPlaybackRate = tg.speed;
    v.playbackRate = tg.speed;
    if (src.current !== tg.mediaId) {
      src.current = tg.mediaId;
      pending.current = tg.sourceS;
      v.src = clipUrl(tg.mediaId); // starts the load; an older play() settles as AbortError (ignored)
    } else if (v.readyState >= 1) {
      pending.current = null;
      if (Math.abs(v.currentTime - tg.sourceS) > SEEK_SKIP_S || v.ended) {
        try { v.currentTime = tg.sourceS; } catch { /* ignore */ }
      }
    } else {
      pending.current = tg.sourceS;
    }
    reconcileVideo();
  }, [reconcileVideo]);

  useImperativeHandle(handle, () => ({
    prime(play: boolean) {
      const v = vid.current;
      const a = aud.current;
      if (!play) {
        v?.pause();
        a?.pause();
        return;
      }
      // Inside the tap: start both elements so iOS lets them play; the effects put them in the right place.
      soundStop.current = false;
      if (v && src.current && v.paused && !v.ended) v.play().catch(() => {});
      if (a && soundSrc.current && a.paused) a.play().catch(() => {});
    },
  }), []);

  // A seek, clip change or edit: move the video (and the sound) to the new target.
  useEffect(() => {
    applyTarget();
    syncSound(true);
  }, [player.seq, applyTarget, syncSound]);

  // Play / pause / scrub: reconcile, then run the frame loop while playing.
  useEffect(() => {
    if (!wantsPlay()) {
      reconcileVideo();
      syncSound(false);
      return;
    }
    if (src.current !== live.current.player.target?.mediaId) applyTarget(); // after a load error: reload on play
    else reconcileVideo();
    syncSound(true);
    let raf = 0;
    let lastTick = 0;
    let lastHeal = 0;
    const loop = (now: number) => {
      const v = vid.current;
      const { player: p, state: s, dispatch: d } = live.current;
      if (v && p.playing && !p.scrubbing) {
        const uid = shown.current;
        if (uid && pending.current == null && !v.seeking && v.readyState >= 2) {
          const c = s.clips[p.index];
          const atOut = !!c && c.uid === uid && v.currentTime >= c.outS - END_EPS;
          if (v.ended) d({ type: "ended", uid, clips: s.clips });
          else if (atOut || now - lastTick >= TICK_MS) {
            lastTick = now;
            d({ type: "tick", uid, sourceS: v.currentTime, clips: s.clips });
          }
        }
        if (v.paused && !v.ended && pending.current == null && now - lastHeal > HEAL_MS) {
          lastHeal = now;
          reconcileVideo();
        }
        syncSound(false);
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [player.playing, player.scrubbing, applyTarget, reconcileVideo, syncSound]);

  // Original audio level (the preview tops out at 100%; 0 mutes).
  useEffect(() => {
    const v = vid.current;
    if (!v) return;
    v.volume = Math.min(1, Math.max(0, state.originalVolume));
    v.muted = state.originalVolume <= 0;
  }, [state.originalVolume]);

  // A sound picked, changed or removed: swap the <audio> file (the element itself stays mounted).
  const soundId = state.sound?.soundId ?? null;
  useEffect(() => {
    const a = aud.current;
    if (!a || soundSrc.current === soundId) return;
    soundSrc.current = soundId;
    soundStop.current = false;
    live.current.onSoundError?.(null);
    a.pause();
    if (soundId) a.src = soundUrl(soundId);
    else {
      a.removeAttribute("src");
      a.load();
    }
    syncSound(true);
  }, [soundId, syncSound]);
  // Start point or level moved: follow at once.
  useEffect(() => { syncSound(true); }, [state.sound?.offsetS, syncSound]);
  useEffect(() => { syncSound(false); }, [state.sound?.volume, syncSound]);

  // Unmount: let go of both files.
  useEffect(() => () => {
    for (const m of [vid.current, aud.current]) {
      if (!m) continue;
      m.pause();
      m.removeAttribute("src");
      m.load();
    }
  }, []);

  const activeIds = useMemo(() => new Set(activeTexts(state.texts, player.t).map((x) => x.uid)), [state.texts, player.t]);
  const tg = player.target;
  const empty = state.clips.length === 0;
  return (
    <div onPointerDown={() => onSelectText(null)} className="@container relative size-full overflow-hidden rounded-ds-lg border border-ds-line bg-ds-raised">
      <video
        ref={vid}
        playsInline
        preload="metadata"
        poster={tg ? posterSrc(tg.mediaId) : undefined}
        aria-label="Studio preview"
        onLoadedMetadata={(e) => {
          const v = e.currentTarget;
          const p = pending.current;
          pending.current = null;
          v.playbackRate = live.current.player.target?.speed ?? 1;
          if (p != null) {
            try { v.currentTime = Number.isFinite(v.duration) ? Math.min(p, Math.max(0, v.duration - 0.05)) : p; } catch { /* ignore */ }
          }
          reconcileVideo();
        }}
        onError={() => {
          if (!src.current) return; // a cleared source, not a failure
          pending.current = null;
          src.current = null;
          if (live.current.player.target) live.current.dispatch({ type: "error", message: CLIP_LOAD_ERROR });
        }}
        onEnded={(e) => {
          const uid = shown.current;
          const { player: p, state: s } = live.current;
          if (uid && e.currentTarget.ended && p.playing) live.current.dispatch({ type: "ended", uid, clips: s.clips });
        }}
        className={cx("absolute inset-0 size-full", empty && "invisible", state.fit === "fill" ? "object-cover" : "object-contain")}
      />
      <audio
        ref={aud}
        preload="auto"
        loop
        onLoadedMetadata={() => syncSound(true)}
        onError={() => {
          if (!soundSrc.current) return;
          soundStop.current = true;
          live.current.onSoundError?.(SOUND_LOAD_ERROR);
        }}
      />
      {empty ? (
        <div className="absolute inset-0 grid place-items-center p-6 text-center text-[14px] text-ds-muted">Add a clip to start.</div>
      ) : null}
      {player.error ? (
        <div role="alert" className="absolute inset-x-2 top-2 flex items-start gap-2 rounded-ds-sm border border-ds-line bg-ds-card p-2 text-[13px] text-ds-text">
          <Icon name="alert" size={16} className="mt-px shrink-0 text-ds-warn" />
          <span>{player.error}</span>
        </div>
      ) : null}
      <TextOverlay texts={state.texts} activeIds={activeIds} selected={selectedText} onSelect={onSelectText} onPatch={onPatchText} />
    </div>
  );
}

/** iOS ignores media `volume` (only the phone's buttons set it). True there, so the Sound panel can say so. */
export function useFixedVolume(): boolean {
  const [fixed, setFixed] = useState(false);
  useEffect(() => {
    try {
      const a = document.createElement("audio");
      a.volume = 0.5;
      setFixed(a.volume === 1);
    } catch { /* ignore */ }
  }, []);
  return fixed;
}
