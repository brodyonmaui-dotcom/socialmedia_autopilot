import type { Platform } from "@autopilot/core";
import type { CapsView } from "./caps.js";

/** "Saved · default 5 · max 25" / "Default · max 25" under a cap input. Pure. */
export function capHelper(p: Platform, caps: Pick<CapsView, "stored" | "defaults" | "limits">): string {
  const stored = caps.stored[p];
  const max = `max ${caps.limits[p]}`;
  if (stored === undefined || stored === caps.defaults[p]) return `Default · ${max}`;
  return `Saved · default ${caps.defaults[p]} · ${max}`;
}

/** Why TikTok's default is low (F29), and what a high one risks: shown under the TikTok daily limit. Pure. */
export const TIKTOK_CAP_NOTE = "This limit is yours to change. It starts low because small accounts often reach more people with 1 or 2 posts a day, and TikTok refuses posts when there are too many in a day (it doesn't say how many).";
