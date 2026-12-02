"use client";

import { useEffect, useRef, useState } from "react";
import { toggleBlock } from "../../lib/platforms/catchup-view.js";
import { Toggle } from "../ui/index.js";

/** "Turn on daily catch-up". Disabled until the probe flag is set; turning it off is always possible. */
export function CatchupAutoToggle({ on, probeOk, action }: { on: boolean; probeOk: boolean; action: (fd: FormData) => void | Promise<void> }) {
  const form = useRef<HTMLFormElement>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => setBusy(false), [on]);
  const blocked = toggleBlock(probeOk, on);
  return (
    <form ref={form} action={action}>
      <input type="hidden" name="on" value={on ? "off" : "on"} readOnly />
      <Toggle
        label="Turn on daily catch-up"
        description={
          blocked ??
          (on
            ? "On: every day at 4:10 AM your new Instagram reels become TikTok and YouTube drafts (up to 10 a day). You still approve each one."
            : "Off: it only runs when you run the command. When on, new reels become drafts every day at 4:10 AM; you still approve each one.")
        }
        checked={on}
        disabled={busy || blocked !== null}
        onChange={() => {
          setBusy(true);
          form.current?.requestSubmit();
        }}
      />
    </form>
  );
}
