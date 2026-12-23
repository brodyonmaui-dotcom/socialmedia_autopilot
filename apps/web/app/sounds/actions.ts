"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireSession } from "../../lib/auth/require.js";
import { getPool } from "../../lib/db.js";
import { archiveSound, changeSound } from "../../lib/sounds/sounds.js";

/**
 * Sounds server actions (the upload itself is POST /app/media/sound). Every one needs a session; errors become a fixed
 * message (never echoed). None of them publishes or deletes: archive sets archived_at.
 * Each redirects back with the result in the URL, so a refresh never re-sends the form.
 */
async function run(fn: () => Promise<{ ok: boolean }>, done: string, gone: string): Promise<never> {
  let to: Record<string, string>;
  try {
    to = (await fn()).ok ? { done } : { error: gone };
  } catch (err) {
    console.error(`sounds ${done} failed: ${(err as Error).name}`);
    to = { error: "Something went wrong. Try again." };
  }
  revalidatePath("/sounds");
  redirect(`/sounds?${new URLSearchParams(to).toString()}`);
}

/** Name, what it's for, and his note (form fields `soundId`, `name`, `use`, `note`). */
export async function saveSoundForm(formData: FormData): Promise<void> {
  await requireSession();
  const f = (k: string) => String(formData.get(k) ?? "");
  await run(() => changeSound(getPool(), f("soundId"), { name: f("name"), use: f("use"), his: f("note") }), "saved", "That sound isn't there any more.");
}

/** Archive one sound (form field `soundId`). */
export async function archiveSoundForm(formData: FormData): Promise<void> {
  await requireSession();
  await run(() => archiveSound(getPool(), String(formData.get("soundId") ?? "")), "archived", "That sound was already archived.");
}
