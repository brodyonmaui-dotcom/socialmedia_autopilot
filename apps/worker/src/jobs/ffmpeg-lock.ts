// F28: ONE heavy ffmpeg job at a time across processes. The catch-up CLI (`./infra/probe.sh catchup --apply`, `ig-media`)
// runs in its own container, outside the worker's in-process ffmpeg gate, on a 2 vCPU box without swap. Every gated
// ffmpeg run takes this Postgres advisory lock inside its gate slot: the worker SHARED (its own FFMPEG_CONCURRENCY still
// applies), the CLI EXCLUSIVE (it waits for the worker's running ffmpeg and holds new ones off while its own runs).
import type { FfmpegCrossProcessLock } from "@autopilot/media";
import type { ConnectPool } from "./weekly-draft.js";

/** 0x0f280002 ("F28 ffmpeg"); see OUTBOX_LOCK_KEY / IG_CATCHUP_LOCK_KEY for the other keys in use. */
export const FFMPEG_LOCK_KEY = 0x0f280002;

export function pgFfmpegLock(pool: ConnectPool, o: { exclusive: boolean; key?: number }): FfmpegCrossProcessLock {
  const key = o.key ?? FFMPEG_LOCK_KEY;
  const fnName = o.exclusive ? "pg_advisory_lock" : "pg_advisory_lock_shared";
  return async (fn) => {
    let c: Awaited<ReturnType<ConnectPool["connect"]>> | null = null;
    try {
      c = await pool.connect();
      await c.query(`select ${fnName}($1)`, [key]);
    } catch {
      c?.release();
      return fn(); // database trouble never blocks media work: the in-process gate still holds
    }
    try {
      return await fn();
    } finally {
      await c.query(`select ${fnName.replace("_lock", "_unlock")}($1)`, [key]).catch(() => {});
      c.release();
    }
  };
}
