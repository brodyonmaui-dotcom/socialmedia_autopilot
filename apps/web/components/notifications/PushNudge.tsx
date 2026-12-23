"use client";

import { useEffect, useState } from "react";
import { sendTestAction } from "../../app/alerts/push-actions.js";
import { Button, Icon, cx } from "../ui/index.js";
import type { PushSupport } from "./push-client.js";
import { isOn, keepOn, markOffHere, readSupport, turnOn, turnedOffHere } from "./push-device.js";

/** What stands in the way, in his words. "unsupported" (an old browser) says nothing: there's nothing to do about it. */
export const NUDGE: Record<"off" | Exclude<PushSupport, "ok" | "unsupported">, { title: string; body: string }> = {
  off: { title: "Get a buzz when an edit is ready", body: "Also when a post misses its time. This device isn't signed up yet." },
  "no-key": { title: "Your phone can't buzz yet", body: "One step on the server is still missing. Tell Claude: finish the notification setup." },
  "not-installed": { title: "Get a buzz when an edit is ready", body: "iPhones only allow it from the Home Screen: tap Share, then Add to Home Screen, and open the app from there." },
  denied: { title: "Notifications are blocked", body: "Allow them for this app in the phone's Settings, under Notifications." },
};

/** Top of Review: one tap to be told about new edits. Gone once this device is on, or he said "Not on this device". */
export function PushNudge({ vapidPublicKey }: { vapidPublicKey: string | null }) {
  const [state, setState] = useState<keyof typeof NUDGE | "hidden" | "done">("hidden");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (turnedOffHere()) return;
    const s = readSupport(vapidPublicKey !== null);
    if (s === "unsupported") return;
    if (s !== "ok") return setState(s);
    // The keeper may be putting it right at this very moment, so let that finish first.
    keepOn(vapidPublicKey!)
      .catch(() => {})
      .then(isOn)
      .then((on) => setState(on ? "hidden" : "off"))
      .catch(() => setState("off"));
  }, [vapidPublicKey]);

  async function on() {
    setBusy(true);
    setError(null);
    try {
      const r = await turnOn(vapidPublicKey!);
      if (r.ok) {
        setState("done");
        await sendTestAction().catch(() => null);
      } else if (r.denied) setState("denied");
      else setError(r.reason);
    } catch {
      setError("That didn't work. Close the app, open it again and try once more.");
    } finally {
      setBusy(false);
    }
  }

  if (state === "hidden") return null;
  if (state === "done")
    return (
      <p role="status" className="mb-3 flex items-start gap-2 rounded-ds-lg border border-ds-line bg-ds-card p-4 text-[15px] text-ds-text lg:mb-4">
        <Icon name="check" size={16} className="mt-1 shrink-0 text-ds-accent-fg" />
        Notifications are on. A test should arrive within a minute.
      </p>
    );
  const t = NUDGE[state];
  return (
    <section aria-labelledby="nudge-title" className="mb-3 flex flex-col gap-3 rounded-ds-lg border border-ds-line bg-ds-card p-4 sm:flex-row sm:items-center sm:justify-between lg:mb-4">
      <div className="min-w-0">
        <h2 id="nudge-title" className="text-[15px] font-semibold text-ds-text">
          {t.title}
        </h2>
        <p className="text-[14px] text-ds-muted">{t.body}</p>
        {error ? (
          <p role="alert" className="mt-1 text-[14px] text-ds-danger">
            {error}
          </p>
        ) : null}
      </div>
      <div className={cx("grid shrink-0 gap-2", state === "off" ? "grid-cols-2 sm:flex" : "")}>
        {state === "off" ? (
          <Button variant="outline" size="sm" disabled={busy} onClick={on}>
            {busy ? "Turning on…" : "Turn on"}
          </Button>
        ) : null}
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={() => {
            markOffHere();
            setState("hidden");
          }}
        >
          Not on this device
        </Button>
      </div>
    </section>
  );
}
