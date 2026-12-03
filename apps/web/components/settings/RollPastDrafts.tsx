"use client";

import { useEffect, useRef, useState } from "react";
import { setRollPastDraftsAction } from "../../app/settings/actions.js";
import { Toggle } from "../ui/index.js";

/** F30 "Move past drafts to the next open slot", on by default. Drafts only, and they stay drafts. */
export function RollPastDraftsSwitch({ on }: { on: boolean }) {
  const form = useRef<HTMLFormElement>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => setBusy(false), [on]);
  return (
    <form ref={form} action={setRollPastDraftsAction}>
      <input type="hidden" name="on" value={on ? "off" : "on"} readOnly />
      <Toggle
        label="Move past drafts to the next open slot"
        description={
          on
            ? "On: once a draft's time has passed, it moves to the next free time for its platform, within your daily limits. It stays a draft: nothing is approved or posted."
            : "Off: drafts whose time has passed stay where they are and can't be approved until you move them (Move to next open slot in the calendar)."
        }
        checked={on}
        disabled={busy}
        onChange={() => {
          setBusy(true);
          form.current?.requestSubmit();
        }}
      />
    </form>
  );
}
