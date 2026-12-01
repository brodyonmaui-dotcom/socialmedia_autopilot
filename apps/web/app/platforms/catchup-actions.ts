"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireSession } from "../../lib/auth/require.js";
import { getPool } from "../../lib/db.js";
import { setCatchupAuto } from "../../lib/settings/ig-catchup.js";

/**
 * "Turn on daily catch-up" (form field on = "on" | "off"). Writes settings.ig_catchup_auto with the acknowledged settings
 * audit row. Turning it ON is refused until settings.ig_catchup_probe_ok is true (that flag is only ever set by the creator
 * from the runbook). It drafts TikTok and YouTube posts for approval; it never approves or posts anything.
 */
export async function setCatchupAutoAction(fd: FormData): Promise<void> {
  await requireSession();
  const v = String(fd.get("on") ?? "");
  let q: string;
  if (v !== "on" && v !== "off") q = `error=${encodeURIComponent("unknown setting")}`;
  else {
    try {
      const r = await setCatchupAuto(getPool(), v === "on");
      q = r.ok ? `note=${encodeURIComponent(r.after ? "Daily catch-up is on. New reels become drafts you approve." : "Daily catch-up is off.")}` : `error=${encodeURIComponent(r.error)}`;
    } catch (err) {
      console.error(`catch-up toggle failed: ${(err as Error).name}`);
      q = `error=${encodeURIComponent("couldn't save, nothing changed")}`;
    }
  }
  revalidatePath("/platforms/instagram");
  redirect(`/platforms/instagram?${q}#catchup`);
}
