// Server only: what the server knows about phone notifications. Counts, times and the public key: never an endpoint.
import type { Pool } from "pg";
import { isVapidPublicKey } from "../../components/notifications/push-client.js";

/** Written by the worker after every push (alert-push-core.ts PushLast). */
export const ALERT_PUSH_LAST_SETTING = "alert_push_last";

/** The public key, only when the worker can really send: it needs all three names. The other two are never read out. */
export function serverPushKey(env: Record<string, string | undefined> = process.env): string | null {
  const v = (k: string) => env[k]?.trim() ?? "";
  const key = v("VAPID_PUBLIC_KEY");
  return isVapidPublicKey(key) && v("VAPID_PRIVATE_KEY") !== "" && v("VAPID_SUBJECT") !== "" ? key : null;
}

export interface PushLastView {
  at: string;
  test: boolean;
  sent: number;
  revoked: number;
  failed: number;
  codes: number[];
}
export function parsePushLast(v: unknown): PushLastView | null {
  const o = v as Partial<Record<keyof PushLastView, unknown>> | null | undefined;
  if (!o || typeof o.at !== "string" || Number.isNaN(Date.parse(o.at))) return null;
  const n = (x: unknown) => (typeof x === "number" && Number.isInteger(x) && x > 0 ? x : 0);
  return { at: o.at, test: o.test === true, sent: n(o.sent), revoked: n(o.revoked), failed: n(o.failed), codes: Array.isArray(o.codes) ? o.codes.filter((c): c is number => Number.isInteger(c)) : [] };
}
export async function loadPushLast(pool: Pick<Pool, "query">): Promise<PushLastView | null> {
  return parsePushLast((await pool.query("select value from settings where key = $1", [ALERT_PUSH_LAST_SETTING])).rows[0]?.value);
}

/** One line under the switch: did the last one get out? */
export function pushLastLine(l: PushLastView | null, timeZone: string): string | null {
  if (!l) return null;
  const when = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone }).format(new Date(l.at));
  if (l.sent > 0) return `Last one sent ${when}${l.test ? " (a test)" : ""}.`;
  if (l.failed > 0) return `The last one (${when}) didn't get through${l.codes.length ? ` (error ${l.codes.join(", ")})` : ""}. Turn them off and on again on your phone.`;
  if (l.revoked > 0) return `The last one (${when}) had nowhere to go: your phone had dropped the app. Turn them on again there.`;
  return `The last one (${when}) had no phone to go to. Turn them on on your phone.`;
}
