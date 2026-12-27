"use client";

import { VIDEO_TYPES, VIDEO_TYPE_LABELS, type MediaRole, type VideoType } from "@autopilot/core";
import { cleanTopic, EXAMPLE_HELPER, FINAL_HELPER, RAW_HELPER, TOPIC_MAX, type UploadChoices } from "../../lib/library/upload-queue.js";
import { ChoiceChips, type ChoiceOption } from "../ui/ChoiceChips.js";
import { EXAMPLE_TARGETS } from "../../lib/styles/examples.js";
import { Input, Select } from "../ui/index.js";

const TYPE_OPTIONS: ChoiceOption<VideoType>[] = VIDEO_TYPES.map((t) => ({ value: t, label: VIDEO_TYPE_LABELS[t] }));
type RoleChoice = MediaRole | "example";
const ROLE_OPTIONS: ChoiceOption<RoleChoice>[] = [
  { value: "raw", label: "Claude edits it", hint: "you approve" },
  { value: "final", label: "It's finished", hint: "post it as it is" },
  { value: "example", label: "Style example", hint: "never posted" },
];

/** What the next videos are and what happens with them. The type is required (not for a style example). */
export function NewVideoPanel({ choices, onChange }: { choices: UploadChoices; onChange: (c: UploadChoices) => void }) {
  return (
    <div className="flex flex-col gap-4 rounded-ds-lg border border-ds-line bg-ds-card p-4 lg:p-5">
      <ChoiceChips legend={choices.exampleFor ? "What is it? (optional)" : "What is it?"} name="video-type" options={TYPE_OPTIONS} value={choices.videoType} onChange={(videoType) => onChange({ ...choices, videoType })} size="lg" />
      <ChoiceChips
        legend="What happens with it?"
        name="video-role"
        options={ROLE_OPTIONS}
        value={choices.exampleFor ? "example" : choices.role}
        onChange={(v) => onChange(v === "example" ? { ...choices, role: "final", exampleFor: choices.exampleFor ?? EXAMPLE_TARGETS[0]!.value } : { ...choices, role: v, exampleFor: null })}
        columns="grid-cols-3"
        helper={choices.exampleFor ? EXAMPLE_HELPER : choices.role === "raw" ? RAW_HELPER : FINAL_HELPER}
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
    </div>
  );
}
