// Is the server itself fine? Once an hour: did the nightly backup work, is there room on the disk. A problem raises
// one 'config' alert (pushed), again the next day if he dismissed it and it's still there; it closes once it's gone.
import { statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { sanitizeError } from "@autopilot/core";
import { closeServerAlert, raiseServerAlert, SERVER_ALERTS } from "@autopilot/engagement/src/push/server-alerts.js";
import { isValidMediaBase, MEDIA_BASE_INVALID_MESSAGE, type OutboxPool } from "./outbox.js";
import type { BossLike } from "./register-engagement.js";

export const SERVER_CHECK_QUEUE = "server-check";
export const SERVER_CHECK_CRON = "23 * * * *";
/** Written by infra/backup.sh after a backup that arrived (ISO, UTC). */
export const LAST_BACKUP_KEY = "last_backup_at";
/** When this check first ran: until a first backup is reported, the hours count from here. */
export const BACKUP_WATCH_KEY = "backup_watch_since";
/** One nightly run may fail or come late; two in a row may not. */
export const BACKUP_MAX_AGE_H = 36;
export const DISK_MIN_FREE = 0.15;

export interface ServerCheckDeps {
  publicMediaBase?: string;
  now?: Date;
  log?: (line: string) => void;
  /** Free space where the worker writes, 0 to 1. */
  freeShare?: () => Promise<number>;
}

/** Video work goes to the temp folder; in the container that is the server's own disk, shared with the database. */
async function tmpFreeShare(): Promise<number> {
  const s = await statfs(tmpdir());
  return s.bavail / s.blocks;
}

async function backupIsLate(pool: OutboxPool, now: Date): Promise<boolean> {
  await pool.query("insert into settings (key, value, updated_at) values ($1, to_jsonb($2::text), now()) on conflict (key) do nothing", [BACKUP_WATCH_KEY, now.toISOString()]);
  const { rows } = await pool.query("select key, value from settings where key = any($1::text[])", [[LAST_BACKUP_KEY, BACKUP_WATCH_KEY]]);
  const at = (key: string) => Date.parse(String(rows.find((r) => r.key === key)?.value ?? ""));
  const last = Number.isFinite(at(LAST_BACKUP_KEY)) ? at(LAST_BACKUP_KEY) : at(BACKUP_WATCH_KEY);
  return now.getTime() - last > BACKUP_MAX_AGE_H * 3_600_000;
}

export async function runServerCheckOnce(pool: OutboxPool, deps: ServerCheckDeps = {}): Promise<void> {
  const now = deps.now ?? new Date();
  const log = deps.log ?? console.log;
  const settle = async (what: "backup" | "disk", problem: () => Promise<boolean>) => {
    const { message } = SERVER_ALERTS[what];
    try {
      if (!(await problem())) await closeServerAlert(pool, message, now);
      else if (await raiseServerAlert(pool, message, new Date(now.getTime() - 24 * 3_600_000), now)) log(`[server-check] ${what}: alert raised`);
    } catch (err) {
      log(`[server-check] ${what} not checked: ${sanitizeError(err)}`);
    }
  };
  await settle("backup", () => backupIsLate(pool, now));
  await settle("disk", async () => (await (deps.freeShare ?? tmpFreeShare)()) < DISK_MIN_FREE);
  // The outbox raises this one on every tick it skips; nothing there closes it once the address is right.
  if (isValidMediaBase(deps.publicMediaBase)) await closeServerAlert(pool, MEDIA_BASE_INVALID_MESSAGE, now);
}

export async function registerServerCheckJob(boss: BossLike, pool: OutboxPool, env: NodeJS.ProcessEnv): Promise<void> {
  const check = () => runServerCheckOnce(pool, { publicMediaBase: env.PUBLIC_MEDIA_BASE });
  await boss.createQueue(SERVER_CHECK_QUEUE);
  await boss.work(SERVER_CHECK_QUEUE, check);
  await boss.schedule(SERVER_CHECK_QUEUE, SERVER_CHECK_CRON);
  await check().catch(() => {}); // right after a restart too: a fixed setting closes its alert at once
}
