// How much room the archived videos take (server only): the button on Library → Archived and its numbers.
import { NOT_EXAMPLE_SQL } from "@autopilot/core";
import { archivedFiles, autoRemoveOn } from "@autopilot/media/src/archive-clean.js";
import { r2StorageFromEnv, type ListedStorage } from "@autopilot/media/src/storage.js";

export interface ArchiveSpace {
  /** Archived videos whose file can go now. */
  count: number;
  /** Archived too, but something still needs them (an edit in Review or on the calendar, a list for Claude). */
  kept: number;
  /** Their size and everything stored, in bytes; null = storage didn't say. */
  bytes: number | null;
  stored: number | null;
  /** He has said so once: from then on it happens by itself after a week. */
  auto: boolean;
}

const FRESH_MS = 5 * 60_000;
let listed: { at: number; sizes: Map<string, number> } | null = null;
export const forgetSizes = (): void => void (listed = null);

/** Listing everything takes storage a moment, so it's kept for five minutes; the page never waits longer than 4 s for it. */
async function sizes(storage: ListedStorage | null): Promise<Map<string, number> | null> {
  if (!storage) return null;
  if (listed && Date.now() - listed.at < FRESH_MS) return listed.sizes;
  const asked = storage.sizes().then((s) => (s.size ? (listed = { at: Date.now(), sizes: s }).sizes : null));
  asked.catch(() => {});
  return Promise.race([asked, new Promise<null>((r) => setTimeout(() => r(null), 4000))]).catch(() => null);
}

export async function loadArchiveSpace(db: Parameters<typeof archivedFiles>[0], storage: ListedStorage | null = r2StorageFromEnv(process.env)): Promise<ArchiveSpace> {
  const [files, held, auto, all] = await Promise.all([
    archivedFiles(db),
    db.query(`select count(*)::int as n from media m where m.lifecycle = 'archived' and m.r2_key like 'library/%' and ${NOT_EXAMPLE_SQL("m")}`),
    autoRemoveOn(db),
    sizes(storage),
  ]);
  return {
    count: files.length,
    kept: Math.max(0, Number(held.rows[0]?.n ?? 0) - files.length),
    bytes: all ? files.reduce((n, f) => n + (all.get(f.key) ?? 0), 0) : null,
    stored: all ? [...all.values()].reduce((n, b) => n + b, 0) : null,
    auto,
  };
}
