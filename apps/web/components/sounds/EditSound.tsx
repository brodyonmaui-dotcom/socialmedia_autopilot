"use client";

import { useState } from "react";
import { archiveSoundForm, saveSoundForm } from "../../app/sounds/actions.js";
import { SOUND_NOTE_MAX } from "../../lib/sounds/limits.js";
import { SayBox } from "../review/SayBox.js";
import { ChoiceChips } from "../ui/ChoiceChips.js";
import { Button, Input, Sheet } from "../ui/index.js";
import { USE_OPTIONS, type Use } from "./use-label.js";

/** One sound's name, what it's for, and what Claude should know about it. Archive lives here too, away from a stray tap. */
export function EditSound({ id, name, use: was, his }: { id: string; name: string; use: Use; his: string }) {
  const [open, setOpen] = useState(false);
  const [use, setUse] = useState<Use>(was);
  const [note, setNote] = useState(his);
  const [talking, setTalking] = useState(false);
  const form = `sound-${id}`;
  return (
    <>
      <Button variant="ghost" size="sm" onClick={() => setOpen(true)} aria-label={`Edit ${name}`}>
        Edit
      </Button>
      <Sheet
        open={open}
        onClose={() => setOpen(false)}
        title="Edit sound"
        footer={
          <div className="flex gap-2">
            <form action={archiveSoundForm} className="flex-1">
              <input type="hidden" name="soundId" value={id} />
              <Button type="submit" variant="outline" block>
                Archive
              </Button>
            </form>
            <Button type="submit" form={form} variant="solid" disabled={talking} className="flex-1">
              Save
            </Button>
          </div>
        }
      >
        <form id={form} action={saveSoundForm} className="flex flex-col gap-4">
          <input type="hidden" name="soundId" value={id} />
          <input type="hidden" name="note" value={note} />
          <Input label="Name" name="name" defaultValue={name} maxLength={80} autoComplete="off" />
          <ChoiceChips legend="What is it for?" name="use" options={USE_OPTIONS} value={use} onChange={setUse} columns="grid-cols-3" />
          <SayBox label="Note for Claude (optional)" placeholder="Start at 0:45, where the drums come in" helper="Which part to use, or what it goes with." value={note} onChange={setNote} onTalking={setTalking} live={open} max={SOUND_NOTE_MAX} />
        </form>
      </Sheet>
    </>
  );
}
