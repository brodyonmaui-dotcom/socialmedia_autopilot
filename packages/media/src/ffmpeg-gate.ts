/**
 * In-process priority semaphore for heavy ffmpeg work (ingest remux, poster+fingerprint, background QA, fingerprint
 * backfill, later the Studio render). At most FFMPEG_CONCURRENCY (default 1, clamped 1..4) run at once; waiting
 * "ingest" work always starts before waiting "background" work, FIFO within a priority. A throwing fn releases its
 * slot, so the gate can't deadlock. Work already running is never interrupted.
 */
export type FfmpegPriority = "ingest" | "background";

export interface FfmpegGate {
  run<T>(priority: FfmpegPriority, fn: () => Promise<T>): Promise<T>;
  /** Running now / waiting, for tests and logs. */
  stats(): { active: number; waiting: { ingest: number; background: number } };
}

/** FFMPEG_CONCURRENCY → 1..4 (anything unreadable = 1). */
export function ffmpegConcurrencyFromEnv(env: Record<string, string | undefined> = process.env): number {
  const n = Math.floor(Number(env.FFMPEG_CONCURRENCY));
  return Number.isFinite(n) ? Math.min(4, Math.max(1, n)) : 1;
}

export function createFfmpegGate(limit: () => number = () => ffmpegConcurrencyFromEnv()): FfmpegGate {
  let active = 0;
  const queues: Record<FfmpegPriority, Array<() => void>> = { ingest: [], background: [] };

  const pump = () => {
    while (active < Math.max(1, limit())) {
      const next = queues.ingest.shift() ?? queues.background.shift();
      if (!next) return;
      active++;
      next();
    }
  };

  return {
    run<T>(priority: FfmpegPriority, fn: () => Promise<T>): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        queues[priority === "ingest" ? "ingest" : "background"].push(() => {
          // fn may throw synchronously or reject: either way the slot is released and the caller sees the error.
          Promise.resolve()
            .then(fn)
            .then(resolve, reject)
            .finally(() => {
              active--;
              pump();
            });
        });
        pump();
      });
    },
    stats: () => ({ active, waiting: { ingest: queues.ingest.length, background: queues.background.length } }),
  };
}

const shared = createFfmpegGate();

/** Run `fn` under the process-wide ffmpeg gate. */
export function withFfmpeg<T>(priority: FfmpegPriority, fn: () => Promise<T>): Promise<T> {
  return shared.run(priority, fn);
}
