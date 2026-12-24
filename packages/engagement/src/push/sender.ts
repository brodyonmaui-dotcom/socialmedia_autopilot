import webpush from "web-push";
import type { PushSender } from "./core.js";

/** Socket timeout per push request; a hung push service must not hold the minute tick. */
export const PUSH_SEND_TIMEOUT_MS = 10_000;

/**
 * Wraps `web-push` (VAPID + aes128gcm). A non-2xx answer comes back as its status (the core decides:
 * 404/410 revoke, else failed); network errors are thrown and counted by the core. The library's
 * error text can include the endpoint, so nothing here logs it.
 */
export function createWebPushSender(env: NodeJS.ProcessEnv): PushSender {
  const vapidDetails = {
    subject: env.VAPID_SUBJECT ?? "",
    publicKey: env.VAPID_PUBLIC_KEY ?? "",
    privateKey: env.VAPID_PRIVATE_KEY ?? "",
  };
  return {
    async send(sub, payload, opts) {
      try {
        const r = await webpush.sendNotification(sub, payload, { TTL: opts.ttlSeconds, urgency: opts.urgency, vapidDetails, timeout: PUSH_SEND_TIMEOUT_MS });
        return { status: r.statusCode };
      } catch (err) {
        if (err instanceof webpush.WebPushError) return { status: err.statusCode };
        throw new Error("push send failed"); // drop the original message (may carry the endpoint)
      }
    },
  };
}
