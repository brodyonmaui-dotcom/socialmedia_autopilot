// F30 settings key 'roll_past_drafts' = jsonb boolean, ON by default (only exactly false reads as off). When on, the worker's
// hourly roll-past-drafts job moves drafts (only drafts) more than 15 min past their time to the next open slots. They stay
// drafts: nothing is approved or posted.
import type { Pool } from "pg";
import { getSetting, setSetting } from "@autopilot/db";
import { writeSettingsAudit } from "./audit.js";

/** Same key as apps/worker/src/jobs/roll-past-drafts.ts (ROLL_PAST_DRAFTS_KEY). */
export const ROLL_PAST_DRAFTS_KEY = "roll_past_drafts";

/** On unless the stored value is exactly false (a missing row = the default, on). */
export const rollPastDraftsOn = (value: unknown): boolean => value !== false;

export async function getRollPastDrafts(pool: Pool): Promise<boolean> {
  return rollPastDraftsOn(await getSetting<unknown>(pool, ROLL_PAST_DRAFTS_KEY));
}

/** Writes the row and one acknowledged 'settings-change' audit alert, only when the value changes. */
export async function setRollPastDrafts(pool: Pool, on: boolean): Promise<{ before: boolean; after: boolean }> {
  const before = await getRollPastDrafts(pool);
  const after = on === true;
  if (before !== after) {
    await setSetting(pool, ROLL_PAST_DRAFTS_KEY, after);
    await writeSettingsAudit(pool, `Move past drafts to the next open slot: ${after ? "on" : "off"}`);
  }
  return { before, after };
}
