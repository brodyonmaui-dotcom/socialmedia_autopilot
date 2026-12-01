"use client";
import Link from "next/link";
import { memo } from "react";
import { Button, Icon, Select } from "../ui/index.js";
import type { StudioSound } from "../../lib/studio/types.js";
import { LIMITS, type Action, type ESound } from "../../lib/studio/editor-state.js";
import { RangeField, SecField } from "./parts.js";

/**
 * Sound under the original audio + the original's own volume. Picking, changing or removing a sound only
 * changes the project; the preview's one <audio> element follows it (PreviewPlayer), so it can't get stuck.
 */
export const SoundPanel = memo(function SoundPanel({ sounds, sound, originalVolume, fixedVolume = false, error = null, dispatch }: { sounds: StudioSound[]; sound: ESound | null; originalVolume: number; fixedVolume?: boolean; error?: string | null; dispatch: (a: Action) => void }) {
  const pick = (id: string) => {
    const s = sounds.find((x) => x.id === id);
    dispatch({ type: "setSound", sound: s ? { soundId: s.id, name: s.name, durationS: s.durationS } : null });
  };
  return (
    <div className="flex flex-col gap-4">
      <RangeField label="Original audio" value={originalVolume} min={0} max={LIMITS.maxVolume} step={0.05} onChange={(v) => dispatch({ type: "originalVolume", volume: v })} display={originalVolume === 0 ? "Muted" : `${Math.round(originalVolume * 100)}%`} />
      {sounds.length === 0 ? (
        <p className="text-[14px] text-ds-muted">No sounds yet. <Link href="/studio/sounds" className="font-semibold text-ds-accent-fg underline underline-offset-2">Upload one</Link> to put music under your clips.</p>
      ) : (
        <Select label="Sound" value={sound?.soundId ?? ""} onChange={(e) => pick(e.target.value)}>
          <option value="">No sound</option>
          {sounds.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </Select>
      )}
      {sound ? (
        <div className="flex flex-col gap-3 border-t border-ds-line pt-4">
          <RangeField label="Sound volume" value={sound.volume} min={0} max={LIMITS.maxVolume} step={0.05} onChange={(v) => dispatch({ type: "patchSound", patch: { volume: v } })} display={sound.volume === 0 ? "Muted" : `${Math.round(sound.volume * 100)}%`} />
          <SecField label="Start the sound at (s)" value={sound.offsetS} max={sound.durationS ?? undefined} onChange={(v) => dispatch({ type: "patchSound", patch: { offsetS: v } })} />
          <Button variant="outline" size="sm" onClick={() => dispatch({ type: "setSound", sound: null })}>Remove sound</Button>
        </div>
      ) : null}
      {error ? (
        <p className="flex items-start gap-2 text-[13px] text-ds-warn" role="alert"><Icon name="alert" size={16} className="mt-px shrink-0" />{error}</p>
      ) : null}
      <p className="text-[13px] text-ds-muted">
        {fixedVolume ? "On iPhone the preview plays at the phone's own volume; the export uses these levels. " : "The preview plays at most 100%; the export applies the full level. "}
        A sound shorter than the video loops. <Link href="/studio/sounds" className="font-semibold text-ds-accent-fg underline underline-offset-2">Manage sounds</Link>
      </p>
    </div>
  );
});
