"use client";

import { useEffect, useRef, useState } from "react";
import { setAutoDraftsAction } from "../../app/settings/actions.js";
import { Toggle } from "../ui/index.js";

/** "Automatic drafts from clips you marked Ready", off by default. Drafts only: you approve every post. */
export function AutoDraftsSwitch({ on }: { on: boolean }) {
  const form = useRef<HTMLFormElement>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => setBusy(false), [on]);
  return (
    <form ref={form} action={setAutoDraftsAction}>
      <input type="hidden" name="on" value={on ? "off" : "on"} readOnly />
      <Toggle
        label="Automatic drafts from clips you marked Ready"
        description={
          on
            ? "On: the app plans draft posts from clips you filed as Ready in Sort your library, with captions that match the type you set. Nothing is posted until you approve it."
            : "Off: nothing is drafted for you. When on, it only uses clips you filed as Ready in Sort your library (captions come from the type you set), and every post still waits for your approval."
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
