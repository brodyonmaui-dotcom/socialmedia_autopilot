"use client";

import { useState, type ReactNode } from "react";
import { useFormStatus } from "react-dom";
import type { EditStyle } from "@autopilot/media/src/style.js";
import { saveStyleAction } from "../../app/styles/actions.js";
import { beatNote, BOUNDS_TEXT, formValues, HOOK_FONT_OPTIONS, STYLE_TYPE_LABEL } from "../../lib/styles/form.js";
import { Button, InlineNotice, Input, Select, Toggle } from "../ui/index.js";

function Save() {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" disabled={pending}>
      {pending ? "Saving…" : "Save style"}
    </Button>
  );
}

const Group = ({ title, children }: { title: string; children: ReactNode }) => (
  <fieldset className="flex flex-col gap-3 border-t border-ds-line pt-4 first:border-t-0 first:pt-0">
    <legend className="ds-label mb-1 text-ds-muted">{title}</legend>
    {children}
  </fieldset>
);

/** The EditStyle controls with plain labels and the bounds the server enforces. Native number inputs (44 px, iOS keypad). */
export function StyleForm({ style, sounds }: { style: EditStyle; sounds: Array<{ id: string; name: string }> }) {
  const v = formValues(style);
  const [mode, setMode] = useState(v.musicMode);
  const [beat, setBeat] = useState(v.beatSync);
  const [hook, setHook] = useState(v.hookOn);
  const note = beatNote(mode, beat);
  const num = { type: "number", inputMode: "decimal" as const, step: "any" };
  return (
    <form action={saveStyleAction} className="flex flex-col gap-5">
      <input type="hidden" name="type" value={style.type} />
      <Group title="Length and cuts">
        <div className="grid grid-cols-2 gap-3">
          <Input label="Shortest video (s)" name="lengthMin" defaultValue={v.lengthMin} {...num} />
          <Input label="Longest video (s)" name="lengthMax" defaultValue={v.lengthMax} {...num} />
        </div>
        <p className="ds-helper -mt-1">Each video ends up {BOUNDS_TEXT.length} long.</p>
        <div className="grid grid-cols-2 gap-3">
          <Input label="Shortest shot (s)" name="shotMin" defaultValue={v.shotMin} {...num} />
          <Input label="Longest shot (s)" name="shotMax" defaultValue={v.shotMax} {...num} />
        </div>
        <p className="ds-helper -mt-1">How long one piece of a clip stays on screen: {BOUNDS_TEXT.shot}.</p>
        <div className="grid grid-cols-2 gap-3">
          <Input label="Clips per video" name="maxClips" defaultValue={v.maxClips} type="number" inputMode="numeric" step={1} helper={`Up to ${BOUNDS_TEXT.maxClips}.`} />
          <Select label="Speed" name="speed" defaultValue={v.speed} helper="Slow-mo suits poses.">
            <option value="0.75">Slow (0.75×)</option>
            <option value="1">Normal (1×)</option>
            <option value="1.25">Fast (1.25×)</option>
          </Select>
        </div>
        <Select label="Which moments" name="pick" defaultValue={v.pick} helper="The reps pick the most movement; steady poses pick the calmest, best-lit moment.">
          <option value="action">The reps (most movement)</option>
          <option value="steady">Steady poses (least movement)</option>
        </Select>
      </Group>

      <Group title="Sound">
        <Select label="Music" name="musicMode" value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
          <option value="library">A sound from my Sounds</option>
          <option value="in-app">Add the sound in TikTok instead</option>
          <option value="none">No music</option>
        </Select>
        {mode === "library" ? (
          <div className="grid grid-cols-2 gap-3">
            <Select label="Which sound" name="soundId" defaultValue={v.soundId} helper={sounds.length ? "Any sound = one of yours per video." : "No sounds yet: add one in Studio."}>
              <option value="">Any of my sounds</option>
              {sounds.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </Select>
            <Input label="Music volume (%)" name="musicVolumePct" defaultValue={v.musicVolumePct} type="number" inputMode="numeric" step={1} helper={BOUNDS_TEXT.volume} />
          </div>
        ) : (
          <>
            <input type="hidden" name="musicVolumePct" value={v.musicVolumePct} />
            <input type="hidden" name="soundId" value="" />
            {mode === "in-app" ? <p className="ds-helper">Videos go out without a sound bed. On TikTok they land in your inbox as drafts so you can add a trending sound there.</p> : null}
          </>
        )}
        <Input label="Sound from the clips (%)" name="originalVolumePct" defaultValue={v.originalVolumePct} type="number" inputMode="numeric" step={1} helper={`Gym noise is about 15. ${BOUNDS_TEXT.volume}.`} />
        <Toggle label="Cut on the beat" name="beatSync" checked={beat} onChange={setBeat} description="Cuts land on the music's beats. Needs a sound from Sounds." />
        {note ? <InlineNotice tone="warn">{note}</InlineNotice> : null}
      </Group>

      <Group title="Text on the video">
        <Toggle label="Show a hook text at the start" name="hookOn" checked={hook} onChange={setHook} description="A short line from the hook bank. Never names a place." />
        <div className="grid grid-cols-2 gap-3">
          <Select label="Where" name="hookPosition" defaultValue={v.hookPosition} disabled={!hook}>
            <option value="top">Top</option>
            <option value="center">Middle</option>
          </Select>
          <Input label="Shown for (s)" name="hookDuration" defaultValue={v.hookDuration} type="number" inputMode="decimal" step="any" disabled={!hook} helper={BOUNDS_TEXT.hook} />
        </div>
        <Select label="Text font" name="hookFont" defaultValue={v.hookFont} disabled={!hook} helper="Instagram-style lettering. Studio shows each font.">
          {HOOK_FONT_OPTIONS.map((f) => (
            <option key={f.id} value={f.id}>
              {f.label}
            </option>
          ))}
        </Select>
        {!hook ? (
          <>
            <input type="hidden" name="hookPosition" value={v.hookPosition} />
            <input type="hidden" name="hookDuration" value={v.hookDuration} />
            <input type="hidden" name="hookFont" value={v.hookFont} />
          </>
        ) : null}
      </Group>

      <Group title="Frame">
        <Select label="How clips fill the screen" name="fit" defaultValue={v.fit} helper="Fill crops to cover the whole 9:16 screen; fit keeps the whole picture on a blurred background.">
          <option value="fill">Fill the screen</option>
          <option value="fit">Fit the whole picture</option>
        </Select>
      </Group>

      <div className="flex flex-wrap items-center gap-3">
        <Save />
        <p className="ds-helper">Applies to new {STYLE_TYPE_LABEL[style.type].toLowerCase()} edits. Videos already in Review don&apos;t change.</p>
      </div>
    </form>
  );
}
