// Settings key 'ig_trial_reels' = jsonb boolean, OFF by default (only exactly true reads as on). The worker reads it per outbox tick and
// publishes Instagram reels as trial reels (MANUAL graduation) only when it is on AND followers >= trial_reels_min_followers (default 200).
import type { Pool } from "pg";
import { IG_TRIAL_REELS_KEY, TRIAL_REELS_MIN_FOLLOWERS_DEFAULT, TRIAL_REELS_MIN_FOLLOWERS_KEY } from "@autopilot/core";
import { getSetting, setSetting } from "@autopilot/db";
import { writeSettingsAudit } from "./audit.js";

export interface IgTrialView {
  on: boolean;
  followers: number | null;
  min: number;
}

/** Instagram gives trial reels to creator accounts from 200 followers. Not known yet = let Instagram decide. */
export const trialAllowed = (v: IgTrialView): boolean => v.followers === null || v.followers >= v.min;
export const trialNote = (v: IgTrialView): string => `Instagram allows trial reels from ${v.min} followers, and you have ${v.followers}.`;

/** One line on where trial reels stand. */
export function trialStatus(v: IgTrialView): string {
  if (!trialAllowed(v)) return trialNote(v);
  return v.on ? "Trial reels are on: new reels go only to people who don't follow you." : "Trial reels are off in Settings. You can still choose one per video in Review.";
}

/** Of these posts that haven't gone out: the ones that will be trial reels. */
export async function plannedTrials(pool: Pool, v: IgTrialView, itemIds: readonly string[]): Promise<Set<string>> {
  if (!trialAllowed(v) || !itemIds.length) return new Set();
  const { rows } = await pool.query(`select id, trial from batch_items where id = any($1::uuid[])`, [itemIds]);
  return new Set((rows as Array<{ id: string; trial: Record<string, unknown> | null }>).filter((r) => (r.trial === null ? v.on && v.followers !== null : !!r.trial.graduationStrategy)).map((r) => r.id));
}

export async function getIgTrialReels(pool: Pool): Promise<IgTrialView> {
  const on = (await getSetting<unknown>(pool, IG_TRIAL_REELS_KEY)) === true;
  const m = await getSetting<unknown>(pool, TRIAL_REELS_MIN_FOLLOWERS_KEY);
  const min = typeof m === "number" && Number.isInteger(m) && m > 0 ? m : TRIAL_REELS_MIN_FOLLOWERS_DEFAULT;
  const { rows } = await pool.query(`select followers from account_snapshots where platform = 'instagram' and followers is not null order by captured_on desc limit 1`);
  return { on, followers: rows[0]?.followers == null ? null : Number(rows[0].followers), min };
}

export async function setIgTrialReels(pool: Pool, on: boolean): Promise<{ before: boolean; after: boolean }> {
  const before = (await getSetting<unknown>(pool, IG_TRIAL_REELS_KEY)) === true;
  const after = on === true;
  if (before !== after) {
    await setSetting(pool, IG_TRIAL_REELS_KEY, after);
    await writeSettingsAudit(pool, `Instagram trial reels: ${after ? "on" : "off"}`, "instagram");
  }
  return { before, after };
}
