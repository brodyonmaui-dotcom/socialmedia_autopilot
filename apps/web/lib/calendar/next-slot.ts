// "Next open <platform> slot" for the Move dialog. Reuses the scheduler (assignSlots) exactly like the
// missed-post reschedule: one item, one platform, sameDay = earliest free time, window [after, after + 30 days),
// against every non-rejected timed post (minus the movers) so caps, gaps and taken slots are respected.
import type { Pool } from "pg";
import { assignSlots, localDate, SLOT_HORIZON_DAYS, SLOT_HORIZON_MS, type CadenceSettings, type ExistingPost, type Platform } from "@autopilot/core";
import { loadCadence } from "@autopilot/db";

export const NEXT_SLOT_HORIZON_MS = SLOT_HORIZON_MS;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type SlotDb = Pick<Pool, "query">;

export interface SlotPicker {
  /** Earliest open slot for `platform` (ISO) or null; the slot is then taken for later picks. */
  pick(platform: Platform): string | null;
  /** Forget a pick (e.g. a duplicate-clip skip) so it doesn't block others. */
  release(platform: Platform, at: string): void;
}

/**
 * Pure: a picker over `existing` (copied; picks are added to the copy). Each pick is the earliest free slot in
 * [after, after + 30 days) for one platform, capped and gapped like every other placement (assignSlots, sameDay).
 */
export function slotPicker(cadence: CadenceSettings, existing: readonly ExistingPost[], after: Date, timeZone: string): SlotPicker {
  const taken: ExistingPost[] = [...existing];
  const notAfter = new Date(after.getTime() + NEXT_SLOT_HORIZON_MS);
  const key = "next-slot";
  return {
    pick(platform: Platform): string | null {
      const res = assignSlots({
        weekStart: localDate(after, timeZone),
        days: SLOT_HORIZON_DAYS + 1, // the window can touch one more local date
        items: [{ key, platforms: [platform], window: { notBefore: after.toISOString(), notAfter: notAfter.toISOString() }, sameDay: true }],
        cadence,
        timeZone,
        existing: taken,
        now: after,
      });
      const at = res.assignments.find((a) => a.key === key && a.platform === platform)?.scheduledFor ?? null;
      if (at) taken.push({ platform, scheduledFor: at });
      return at;
    },
    release(platform: Platform, at: string): void {
      const i = taken.findIndex((e) => e.platform === platform && e.scheduledFor === at);
      if (i >= 0) taken.splice(i, 1);
    },
  };
}

/** Every non-rejected timed post around [after, after + 30 days) (a day either side, for caps and gaps), minus `excludeItemIds`. */
export async function loadSlotExisting(db: SlotDb, after: Date, excludeItemIds: string[] = []): Promise<ExistingPost[]> {
  const exclude = excludeItemIds.filter((i) => UUID.test(i));
  const notAfter = new Date(after.getTime() + NEXT_SLOT_HORIZON_MS);
  const rows = await db.query(
    `select platform, scheduled_for from batch_items
      where scheduled_for is not null and status <> 'rejected' and not (id = any($1::uuid[]))
        and scheduled_for >= $2 and scheduled_for < $3`,
    [exclude, new Date(after.getTime() - 86_400_000), new Date(notAfter.getTime() + 86_400_000)],
  );
  return rows.rows.map((r) => ({ platform: r.platform as Platform, scheduledFor: new Date(r.scheduled_for as Date | string).toISOString() }));
}

/**
 * A picker for several slots in one go (library "Add to calendar"): loads cadence + the existing posts ONCE, then each
 * `pick(platform)` returns the earliest open slot and remembers it, so later picks see it (caps, gaps and taken times
 * hold across the whole selection). `release` forgets a pick (e.g. a duplicate-clip skip) so it doesn't block others.
 */
export async function createSlotPicker(db: SlotDb, after: Date, timeZone: string, excludeItemIds: string[] = []): Promise<SlotPicker> {
  const [cadence, existing] = await Promise.all([loadCadence(db as Pool), loadSlotExisting(db, after, excludeItemIds)]);
  return slotPicker(cadence, existing, after, timeZone);
}

/** ISO of the earliest open slot for `platform` after `after` (within the horizon), or null. Read-only. */
export async function nextAvailableSlot(pool: Pool, platform: Platform, after: Date, timeZone: string, excludeItemIds: string[] = []): Promise<string | null> {
  return (await createSlotPicker(pool, after, timeZone, excludeItemIds)).pick(platform);
}
