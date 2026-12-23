"use server";

import { askRemake } from "@autopilot/media/src/cloud-remake.js";
import { revalidatePath } from "next/cache";
import { requireSession } from "../../lib/auth/require.js";
import { creatorZone } from "../../lib/calendar/load.js";
import { getPool } from "../../lib/db.js";
import { askedNote } from "../../lib/review/asks.js";
import { loadClaudeList } from "../../lib/review/claude-list.js";
import { editorNow } from "../../lib/review/start-editor.js";

/** "Make a new try" on a posted reel: onto Claude's list. The new version waits in Review; the old one stays up. */
export async function remakeAction(itemId: string, input: { words?: string; chips?: string[] }): Promise<{ ok: true; note: string } | { ok: false; error: string }> {
  await requireSession();
  try {
    const pool = getPool();
    const r = await askRemake(pool, { itemId: String(itemId), words: String(input?.words ?? "").slice(0, 2000), chips: (Array.isArray(input?.chips) ? input.chips : []).map(String) });
    if (!r.ok) return r;
    await editorNow();
    revalidatePath("/review");
    revalidatePath("/platforms/instagram", "layout");
    const list = await loadClaudeList(pool, new Date(), creatorZone().timeZone).catch(() => null);
    return { ok: true, note: askedNote(list, r.id, { existing: r.existing }) };
  } catch (err) {
    console.error(`remake failed: ${(err as Error).name}`);
    return { ok: false, error: "Something went wrong. Nothing was sent. Try again." };
  }
}
