/**
 * Backoff for files whose processing failed for a passing reason (storage, network, a time-out): nothing is written
 * to the database, so the file is tried again, but later and later (5 min, 20 min, 80 min … at most once a day), so one
 * bad file can't take every tick. In memory: a worker restart starts over.
 */
const FIRST_MS = 5 * 60_000;
const MAX_MS = 24 * 3_600_000;

export class RetryLater {
  private readonly failed = new Map<string, { n: number; until: number }>();

  fail(key: string, nowMs: number): void {
    const n = (this.failed.get(key)?.n ?? 0) + 1;
    this.failed.set(key, { n, until: nowMs + Math.min(FIRST_MS * 4 ** (n - 1), MAX_MS) });
  }

  ok(key: string): void {
    this.failed.delete(key);
  }

  /** Keys not to be tried yet. */
  resting(nowMs: number): string[] {
    return [...this.failed].filter(([, f]) => f.until > nowMs).map(([key]) => key);
  }
}
