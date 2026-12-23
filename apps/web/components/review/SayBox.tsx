"use client";

import { useState } from "react";
import { addSpoken } from "../../lib/dictation/wav.js";
import { charCount, REDO_MAX_CHARS } from "../../lib/review/redo.js";
import { InlineNotice, Textarea } from "../ui/index.js";
import { DictateButton } from "./DictateButton.js";

/** The creator's own words: typed, or spoken with "Talk" (the words land in the box and can be changed). `live` = the sheet is open. */
export function SayBox({
  label,
  placeholder,
  helper,
  value,
  onChange,
  onTalking,
  live,
}: {
  label: string;
  placeholder: string;
  helper: string;
  value: string;
  onChange: (next: string | ((cur: string) => string)) => void;
  onTalking: (busy: boolean) => void;
  live: boolean;
}) {
  const [cut, setCut] = useState(false);
  const count = charCount(value);
  const spoken = (words: string) => {
    setCut(addSpoken(value, words, REDO_MAX_CHARS).cut);
    onChange((cur) => addSpoken(cur, words, REDO_MAX_CHARS).text);
  };
  return (
    <>
      <Textarea
        label={label}
        rows={value.length > 160 ? 7 : 3}
        maxLength={REDO_MAX_CHARS}
        placeholder={placeholder}
        value={value}
        onChange={(e) => {
          setCut(false);
          onChange(e.target.value);
        }}
        helper={`${count ? `${count} · ` : ""}${helper}`}
      />
      {live ? <DictateButton onText={spoken} onBusy={onTalking} /> : null}
      {cut ? (
        <InlineNotice tone="warn" live>
          That was more than fits, so the end was left off. Check the last words.
        </InlineNotice>
      ) : null}
    </>
  );
}
