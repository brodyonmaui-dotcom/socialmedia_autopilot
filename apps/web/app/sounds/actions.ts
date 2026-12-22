"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { r2StorageFromEnv } from "@autopilot/media/src/storage.js";
import { requireSession } from "../../lib/auth/require.js";
import { getPool } from "../../lib/db.js";
import { addSound, archiveSound } from "../../lib/sounds/sounds.js";

/**
 * Sounds server actions. Every one needs a session; DB/storage errors become a fixed
 * message (never echoed). None of them publishes or deletes: a sound upload adds a private R2 object + a row,
 * archive sets archived_at.
 * Each redirects back with the result in the URL, so a refresh never re-sends the form.
 */

const note = (path: string, params: Record<string, string>) => `${path}?${new URLSearchParams(params).toString()}`;

/** Upload one mp3/m4a/wav (≤ 15 MB) to R2 `sounds/<sha256>.<ext>` (form fields `file`, optional `name`). */
export async function uploadSoundForm(formData: FormData): Promise<void> {
  await requireSession();
  const file = formData.get("file");
  let to: string;
  if (!(file instanceof File) || file.size === 0) {
    to = note("/sounds", { error: "Pick a file to upload." });
  } else {
    try {
      const storage = r2StorageFromEnv(process.env);
      const bytes = new Uint8Array(await file.arrayBuffer());
      const r = await addSound(getPool(), { fileName: file.name, bytes, name: String(formData.get("name") ?? "") }, storage ? (k, b, t) => storage.putBytes(k, b, t) : null);
      to = r.ok ? note("/sounds", { done: r.already ? "already" : "added" }) : note("/sounds", { error: r.reason });
    } catch (err) {
      console.error(`sounds upload failed: ${(err as Error).name}`);
      to = note("/sounds", { error: "The upload failed. Try again." });
    }
  }
  revalidatePath("/sounds");
  redirect(to);
}

/** Archive one sound (form field `soundId`). */
export async function archiveSoundForm(formData: FormData): Promise<void> {
  await requireSession();
  let to: string;
  try {
    const r = await archiveSound(getPool(), String(formData.get("soundId") ?? ""));
    to = note("/sounds", r.ok ? { done: "archived" } : { error: "That sound was already archived." });
  } catch (err) {
    console.error(`sounds archive failed: ${(err as Error).name}`);
    to = note("/sounds", { error: "Something went wrong." });
  }
  revalidatePath("/sounds");
  redirect(to);
}
