"use client";

import { useEffect, useState } from "react";
import { Button, Card, Chip, Icon, cx } from "../ui/index.js";
import { pushPulse } from "../../lib/alerts/view.js";
import { sendTestAction, type PushActionResult } from "../../app/alerts/push-actions.js";
import type { PushSupport } from "./push-client.js";
import { isOn, readSupport, turnOff, turnOn } from "./push-device.js";

const HINT: Record<Exclude<PushSupport, "ok">, string> = {
  "no-key": "One step on the server is still missing. Tell Claude: finish the notification setup.",
  "not-installed": "To get notifications on iPhone, add this app to the Home Screen (Share → Add to Home Screen), open it from there, then tap Enable.",
  unsupported: "This browser can't receive push notifications.",
  denied: "Notifications are blocked for this app. Allow them in Settings → Notifications, then come back.",
};

/** Static status dot (hard rule 2: nothing pulses); the word next to it carries the meaning. */
const DOT = { accent: "bg-ds-accent", warn: "bg-ds-warn", muted: "bg-ds-muted" } as const;

/**
 * "Enable notifications" (F8). The subscription is only ever created from a tap (iOS requires a user
 * gesture). The VAPID public key comes from the server component at runtime, not NEXT_PUBLIC_*.
 * `lastLine`: how the last push went (lib/push/status.ts), so "it didn't buzz" has an answer.
 */
export function EnablePush({ vapidPublicKey, activeCount, lastLine }: { vapidPublicKey: string | null; activeCount: number; lastLine?: string | null }) {
  const [support, setSupport] = useState<PushSupport | null>(null);
  const [subscribed, setSubscribed] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    const s = readSupport(!!vapidPublicKey);
    setSupport(s);
    if (s !== "ok") return;
    // A browser subscription the server no longer has (e.g. after "Log out everywhere") shows Enable again.
    isOn()
      .then(setSubscribed)
      .catch(() => setSubscribed(false));
  }, [vapidPublicKey, activeCount]);

  async function act(fn: () => Promise<PushActionResult | string>) {
    setBusy(true);
    setMsg(null);
    try {
      const r = await fn();
      if (typeof r === "string") setMsg({ ok: true, text: r });
      else setMsg(r.ok ? { ok: true, text: r.note ?? "Done." } : { ok: false, text: r.reason.slice(0, 160) });
    } catch {
      setMsg({ ok: false, text: "Something went wrong: reload and try again." });
    } finally {
      setBusy(false);
    }
  }

  // Runs inside the tap handler: permission first, while the user gesture is still fresh.
  const enable = () =>
    act(async () => {
      const r = await turnOn(vapidPublicKey!);
      if (r.ok) setSubscribed(true);
      else if (r.denied) setSupport("denied");
      return r.ok ? "Notifications on for this device." : r;
    });

  const disable = () =>
    act(async () => {
      await turnOff();
      setSubscribed(false);
      return "Notifications off for this device.";
    });

  const pulse = pushPulse(support, subscribed);

  return (
    <Card title="Push notifications" titleId="push-title" subtitle="A buzz when an edit is ready, a post misses its time, or something needs you.">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 flex-col gap-3">
          <span className="inline-flex items-center gap-2 text-[15px] font-semibold text-ds-text">
            <span aria-hidden="true" className={cx("size-2 shrink-0 rounded-full", DOT[pulse.tone])} />
            {pulse.label}
          </span>
          {support && support !== "ok" ? (
            <Chip tone="warn" wrap>
              {HINT[support]}
            </Chip>
          ) : null}
          <div className="flex flex-col gap-1">
            <p className="ds-num text-[13px] text-ds-muted">{activeCount === 1 ? "1 device signed up" : `${activeCount} devices signed up`}</p>
            {lastLine ? <p className="ds-num text-[13px] text-ds-muted">{lastLine}</p> : null}
          </div>
        </div>
        <div className="flex min-w-0 flex-col gap-2 sm:w-64 sm:shrink-0">
          {support === "ok" ? (
            subscribed ? (
              <>
                <Button variant="outline" block disabled={busy} onClick={() => act(() => sendTestAction())}>
                  Send test notification
                </Button>
                <Button variant="ghost" block disabled={busy} onClick={disable}>
                  Turn off on this device
                </Button>
              </>
            ) : (
              <Button variant="outline" block disabled={busy || subscribed === null} onClick={enable}>
                Enable notifications
              </Button>
            )
          ) : null}
          {msg ? (
            <p role={msg.ok ? "status" : "alert"} className={cx("flex items-start gap-2 text-[15px] leading-snug", msg.ok ? "text-ds-accent-fg" : "text-ds-danger")}>
              <Icon name={msg.ok ? "check" : "alert"} size={16} className="mt-0.5 shrink-0" />
              {msg.text}
            </p>
          ) : null}
        </div>
      </div>
    </Card>
  );
}
