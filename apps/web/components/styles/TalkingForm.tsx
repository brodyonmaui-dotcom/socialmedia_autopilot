"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { TALKING_BOUNDS, type TalkingStyle, type TalkingType } from "@autopilot/media/src/template-settings.js";
import { saveTalkingStyleAction } from "../../app/styles/actions.js";
import { BED_STEP_DB, bedDbText, bedHelper, bedSoundOf, talkingFrom } from "../../lib/styles/templates.js";
import { Button, Select, Stepper, Toggle } from "../ui/index.js";
import { SaveNote, type SaveMsg } from "./SaveNote.js";

/** Value of the sound picker: none, any of my sounds, or one sound's id. */
const NONE = "none";
const ANY = "any";

/**
 * Yap / Trading: your whole take is kept. The dead air at the start and end can go, the voice is polished (−14 LUFS), and a
 * very quiet ambient sound from Sounds can sit under it. No other cuts.
 */
export function TalkingForm({ type, name, style, sounds }: { type: TalkingType; name: string; style: TalkingStyle; sounds: Array<{ id: string; name: string }> }) {
  const router = useRouter();
  const [bed, setBed] = useState(style.bed.mode === "none" ? NONE : bedSoundOf(style) || ANY);
  const [bedDb, setBedDb] = useState(style.bedDb);
  const [trim, setTrim] = useState(style.trim);
  const [hookText, setHookText] = useState(style.hookText);
  const [msg, setMsg] = useState<SaveMsg>(null);
  const [busy, start] = useTransition();

  const save = () =>
    start(async () => {
      setMsg(null);
      const next = talkingFrom(style, { bed: bed === NONE ? "none" : "library", soundId: bed === NONE || bed === ANY ? "" : bed, bedDb, trim, hookText });
      const r = await saveTalkingStyleAction(type, next);
      if (r.ok) {
        setMsg({ tone: "info", text: `Saved. New ${name.toLowerCase()} edits use these settings.` });
        router.refresh();
      } else setMsg({ tone: "danger", text: r.error });
    });

  return (
    <div className="flex flex-col gap-5">
      <p className="text-[14px] text-ds-muted">Your whole take is kept: no cuts. The voice is cleaned up and levelled, and TikTok posts go out as normal posts (no inbox step).</p>
      <fieldset className="flex flex-col gap-3">
        <legend className="ds-label mb-1 text-ds-muted">Ambient sound</legend>
        <Select label="Sound under your voice" value={bed} onChange={(e) => setBed(e.target.value)} helper={sounds.length ? "Pick a calm, steady sound. None keeps just your voice." : "No sounds yet: add one under Sounds. None keeps just your voice."}>
          <option value={NONE}>None</option>
          <option value={ANY}>Any of my sounds</option>
          {sounds.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </Select>
        <div className="flex flex-col gap-1.5">
          <span className="text-[15px] font-semibold text-ds-text">How far under your voice</span>
          <Stepper label={`Sound level for ${name}`} value={bedDb} min={TALKING_BOUNDS.bedDb.min} max={TALKING_BOUNDS.bedDb.max} step={BED_STEP_DB} onChange={setBedDb} format={bedDbText} disabled={bed === NONE} />
          <p className="ds-helper">{bed === NONE ? "Pick a sound to set its level." : bedHelper(bedDb)}</p>
        </div>
      </fieldset>
      <fieldset className="flex flex-col gap-1">
        <legend className="ds-label mb-1 text-ds-muted">On the video</legend>
        <Toggle label="Trim dead air" description="Cuts the silence at the very start and end of your take (it keeps a beat)." checked={trim} onChange={setTrim} />
        <Toggle label="Hook text at the start" description="A short line at the top for the first seconds. Never names a place." checked={hookText} onChange={setHookText} />
      </fieldset>
      <div className="flex flex-col items-start gap-3">
        <Button onClick={save} disabled={busy}>
          {busy ? "Saving…" : `Save ${name.toLowerCase()} style`}
        </Button>
        <SaveNote msg={msg} />
      </div>
    </div>
  );
}
