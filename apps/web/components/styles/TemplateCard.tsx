"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import type { GymTemplate, TemplateOptions } from "@autopilot/media/src/template-settings.js";
import { saveTemplateOptionsAction } from "../../app/styles/actions.js";
import { musicChoiceOf, soundIdOf, TEMPLATE_BLURB, TEMPLATE_TOGGLES, withMusic, type TemplateMusicChoice } from "../../lib/styles/templates.js";
import type { TemplateLearnData } from "../../lib/styles/load.js";
import { Button, Select, Toggle } from "../ui/index.js";
import { SaveNote, type SaveMsg } from "./SaveNote.js";
import { TemplateLearnPanel } from "./TemplateLearnPanel.js";

/** One gym template: its toggles (grade, outro, S × R, tally…), its sound, then "Learn from examples". */
export function TemplateCard({ template, name, options, sounds, learn }: { template: GymTemplate; name: string; options: TemplateOptions; sounds: Array<{ id: string; name: string }>; learn: TemplateLearnData }) {
  const router = useRouter();
  const [draft, setDraft] = useState<TemplateOptions>(options);
  const [choice, setChoice] = useState<TemplateMusicChoice>(musicChoiceOf(options));
  const [soundId, setSoundId] = useState(soundIdOf(options));
  const [msg, setMsg] = useState<SaveMsg>(null);
  const [busy, start] = useTransition();

  const save = () =>
    start(async () => {
      setMsg(null);
      const r = await saveTemplateOptionsAction(template, withMusic(draft, choice, soundId));
      if (r.ok) {
        setMsg({ tone: "info", text: "Saved. New edits use these settings." });
        router.refresh();
      } else setMsg({ tone: "danger", text: r.error });
    });

  return (
    <div className="flex flex-col gap-5">
      <p className="text-[14px] text-ds-muted">{TEMPLATE_BLURB[template]}</p>
      <fieldset className="flex flex-col gap-1">
        <legend className="ds-label mb-1 text-ds-muted">Options</legend>
        {TEMPLATE_TOGGLES[template].map((t) => (
          <Toggle key={t.key} label={t.label} description={t.description} checked={draft[t.key]} onChange={(on) => setDraft((d) => ({ ...d, [t.key]: on }))} />
        ))}
      </fieldset>
      <fieldset className="flex flex-col gap-3">
        <legend className="ds-label mb-1 text-ds-muted">Sound (Instagram and YouTube)</legend>
        <Select label="Music" value={choice} onChange={(e) => setChoice(e.target.value as TemplateMusicChoice)}>
          <option value="library">A sound from my Sounds</option>
          <option value="none">No music</option>
          <option value="in-app">Add the sound in the app instead</option>
        </Select>
        {choice === "library" ? (
          <Select label="Which sound" value={soundId} onChange={(e) => setSoundId(e.target.value)} helper={sounds.length ? "Any sound = one of yours per video." : "No sounds yet: add one under Sounds."}>
            <option value="">Any of my sounds</option>
            {sounds.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </Select>
        ) : null}
      </fieldset>
      <div className="flex flex-col items-start gap-3">
        <Button onClick={save} disabled={busy}>
          {busy ? "Saving…" : `Save ${name.toLowerCase()} settings`}
        </Button>
        <SaveNote msg={msg} />
      </div>
      <div className="flex flex-col gap-3 border-t border-ds-line pt-4">
        <h3 className="text-[15px] font-semibold text-ds-text">Learn from examples</h3>
        <TemplateLearnPanel template={template} name={name} data={learn} />
      </div>
    </div>
  );
}
