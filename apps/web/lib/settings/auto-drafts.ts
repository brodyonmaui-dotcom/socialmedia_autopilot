// Settings key 'auto_drafts' = jsonb boolean, OFF by default (only exactly true reads as on). When on, the worker's weekly and daily
// top-ups draft posts from clips filed as Ready in Sort your library, with captions from the clip's type. Drafts only: nothing is approved.
import type { Pool } from "pg";
import { getSetting, setSetting } from "@autopilot/db";
import { writeSettingsAudit } from "./audit.js";

/** Same key as apps/worker/src/jobs/weekly-draft.ts (AUTO_DRAFTS_KEY). */
export const AUTO_DRAFTS_KEY = "auto_drafts";

export async function getAutoDrafts(pool: Pool): Promise<boolean> {
  return (await getSetting<unknown>(pool, AUTO_DRAFTS_KEY)) === true;
}

export async function setAutoDrafts(pool: Pool, on: boolean): Promise<{ before: boolean; after: boolean }> {
  const before = await getAutoDrafts(pool);
  const after = on === true;
  if (before !== after) {
    await setSetting(pool, AUTO_DRAFTS_KEY, after);
    await writeSettingsAudit(pool, `Automatic drafts from Ready clips: ${after ? "on" : "off"}`);
  }
  return { before, after };
}
