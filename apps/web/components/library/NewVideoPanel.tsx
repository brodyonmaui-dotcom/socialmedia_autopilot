"use client";

import { VIDEO_TYPES, VIDEO_TYPE_LABELS, type MediaRole, type VideoType } from "@autopilot/core";
import { cleanTopic, EXAMPLE_HELPER, RAW_HELPER, TOPIC_MAX, type UploadChoices } from "../../lib/library/upload-queue.js";
import { ChoiceChips, type ChoiceOption } from "../ui/ChoiceChips.js";
import { EXAMPLE_TARGETS } from "../../lib/styles/examples.js";
import { Input, Select } from "../ui/index.js";

const TYPE_OPTIONS: ChoiceOption<VideoType>[] = VIDEO_TYPES.map((t) => ({ value: t, label: VIDEO_TYPE_LABELS[t] }));
type RoleChoice = MediaRole | "example";
const ROLE_OPTIONS: ChoiceOption<RoleChoice>[] = [
  { value: "raw", label: "Raw", hint: "auto-edit it" },
  { value: "final", label: "Finished", hint: "post as is" },
  { value: "example", label: "Style example", hint: "never posted" },
];

/** "New video": the choices that apply to every file picked in this round (type is required). */
export function NewVideoPanel({ choices, onChange }: { choices: UploadChoices; onChange: (c: UploadChoices) => void }) {
  return (
    <section aria-labelledby="new-video-title" className="flex flex-col gap-4 rounded-ds-lg border border-ds-line bg-ds-card p-4 lg:p-5">
      <div>
        <h3 id="new-video-title" className="ds-heading text-ds-text">
          New video
        </h3>
        <p className="mt-0.5 text-[13px] text-ds-muted">These apply to every file you pick in this round.</p>
      </div>
      <ChoiceChips legend={choices.exampleFor ? "Type (optional)" : "Type (required)"} name="video-type" options={TYPE_OPTIONS} value={choices.videoType} onChange={(videoType) => onChange({ ...choices, videoType })} size="lg" />
      <ChoiceChips
        legend="What is it"
        name="video-role"
        options={ROLE_OPTIONS}
        value={choices.exampleFor ? "example" : choices.role}
        onChange={(v) => onChange(v === "example" ? { ...choices, role: "final", exampleFor: choices.exampleFor ?? EXAMPLE_TARGETS[0]!.value } : { ...choices, role: v, exampleFor: null })}
        columns="grid-cols-3"
        helper={choices.exampleFor ? EXAMPLE_HELPER : choices.role === "raw" ? RAW_HELPER : undefined}
      />
      {choices.exampleFor ? (
        <Select label="It teaches" value={choices.exampleFor} onChange={(e) => onChange({ ...choices, exampleFor: e.target.value })}>
          {EXAMPLE_TARGETS.map((t) => (
            <option key={t.value} value={t.value}>
              {t.label}
            </option>
          ))}
        </Select>
      ) : null}
      <Input
        label="Topic (optional)"
        hideLabel
        placeholder="Topic (optional)"
        maxLength={TOPIC_MAX}
        value={choices.topic}
        onChange={(e) => onChange({ ...choices, topic: cleanTopic(e.target.value) })}
        autoComplete="off"
      />
    </section>
  );
}
