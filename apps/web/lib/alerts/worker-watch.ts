// Server only. The worker sends the pushes, so it can't say that it has stopped itself: the web server looks at its
// heartbeat instead (settings.worker_status) and sends that one push. Started by instrumentation.ts.
import type { Pool } from "pg";
import { PgAlertPushStore } from "@autopilot/engagement/src/push/store.js";
import { ALERT_PUSH_SETTING, alertPushConfigFromEnv, runAlertPushOnce, type PushSender } from "@autopilot/engagement/src/push/core.js";
import { createWebPushSender } from "@autopilot/engagement/src/push/sender.js";
import { closeServerAlert, raiseServerAlert, SERVER_ALERTS } from "@autopilot/engagement/src/push/server-alerts.js";
import { getPool } from "../db.js";
import { parseWorkerStatus, POSTING_SQL, WORKER_STATUS_KEY } from "../status/posting.js";

/** Longer than a deploy takes. */
export const WORKER_DOWN_MS = 15 * 60_000;
export const WATCH_EVERY_MS = 5 * 60_000;

/** One alert and one push per outage; closed when the worker is back. Throws when the database can't be read, and then nothing is sent. */
export async function checkWorkerOnce(
  pool: Pick<Pool, "query">,
  sender: PushSender,
  env: NodeJS.ProcessEnv,
  now: Date = new Date(),
  log: (line: string) => void = console.log,
): Promise<void> {
  const ws = parseWorkerStatus((await pool.query(POSTING_SQL.status, [WORKER_STATUS_KEY])).rows[0]?.value);
  const last = ws?.lastTickAt ?? ws?.startedAt;
  if (!last) return; // it never ran here
  const { message } = SERVER_ALERTS.workerDown;
  if (now.getTime() - Date.parse(last) <= WORKER_DOWN_MS) return closeServerAlert(pool, message, now);
  if (await raiseServerAlert(pool, message, new Date(last), now)) log("[worker-watch] no heartbeat for 15 minutes: alert raised");
  const cfg = alertPushConfigFromEnv(env, (await pool.query(POSTING_SQL.status, [ALERT_PUSH_SETTING])).rows[0]?.value);
  // The claim in the store makes it one push, also when only the posting part of the worker hangs and both try.
  if (cfg.enabled) await runAlertPushOnce(new PgAlertPushStore(pool), sender, { ...cfg, kinds: cfg.kinds.filter((k) => k === "config") }, now, log);
}

const started = globalThis as { __workerWatch?: NodeJS.Timeout };

/** The first look comes after one interval, so a server that just booted has time to start the worker. */
export function startWorkerWatch(): void {
  if (started.__workerWatch || process.env.NODE_ENV !== "production") return;
  const sender = createWebPushSender(process.env);
  started.__workerWatch = setInterval(() => {
    Promise.resolve()
      .then(() => checkWorkerOnce(getPool(), sender, process.env))
      .catch((err) => console.error(`[worker-watch] check failed: ${err instanceof Error ? err.name : "error"}`));
  }, WATCH_EVERY_MS);
  started.__workerWatch.unref();
}
