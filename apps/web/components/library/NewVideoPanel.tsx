"use client";

import { VIDEO_TYPES, VIDEO_TYPE_LABELS, type MediaRole, type VideoType } from "@autopilot/core";
import { cleanTopic, RAW_HELPER, TOPIC_MAX, type UploadChoices } from "../../lib/library/upload-queue.js";
import { ChoiceChips, type ChoiceOption } from "../ui/ChoiceChips.js";
import { Input } from "../ui/index.js";

const TYPE_OPTIONS: ChoiceOption<VideoType>[] = VIDEO_TYPES.map((t) => ({ value: t, label: VIDEO_TYPE_LABELS[t] }));
const ROLE_OPTIONS: ChoiceOption<MediaRole>[] = [
  { value: "raw", label: "Raw", hint: "auto-edit it" },
  { value: "final", label: "Finished", hint: "post as is" },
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
      <ChoiceChips legend="Type (required)" name="video-type" options={TYPE_OPTIONS} value={choices.videoType} onChange={(videoType) => onChange({ ...choices, videoType })} size="lg" />
      <ChoiceChips
        legend="What is it"
        name="video-role"
        options={ROLE_OPTIONS}
        value={choices.role}
        onChange={(role) => onChange({ ...choices, role })}
        columns="grid-cols-2"
        helper={choices.role === "raw" ? RAW_HELPER : undefined}
      />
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
