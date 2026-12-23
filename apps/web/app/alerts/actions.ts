"use server";

import { revalidatePath } from "next/cache";
import { requireSession } from "../../lib/auth/require.js";
import { getPool } from "../../lib/db.js";
import { acknowledge, acknowledgeAll, cleanIds, parseKind } from "../../lib/alerts/queries.js";

export type AckResult = { ok: true; count: number } | { ok: false; reason: string };

/** Runs an acknowledge; DB errors become a fixed message (never echoed), then /notifications and every shell refresh. */
async function run(name: string, fn: () => Promise<number>): Promise<AckResult> {
  let out: AckResult;
  try {
    out = { ok: true, count: await fn() };
  } catch (err) {
    console.error(`alerts ${name} failed: ${(err as Error).name}`);
    out = { ok: false, reason: "something went wrong" };
  }
  // Every page's shell shows the open count and the newest alerts, so refresh the whole layout.
  revalidatePath("/notifications");
  revalidatePath("/", "layout");
  return out;
}

/** One card's "Acknowledge" (form field `id`). Already-acknowledged → no change. */
export async function acknowledgeAction(formData: FormData): Promise<void> {
  const session = await requireSession();
  const ids = cleanIds([formData.get("id")]);
  await run("ack", () => acknowledge(getPool(), ids, session.id));
}

/**
 * "Acknowledge all": every open notice raised up to `before` (when the page was made), so one that arrives later is
 * never acknowledged unseen. With `kind`, only that kind. The Inbox's rows stay: they clear when they're handled.
 */
export async function acknowledgeAllAction(input: { before: string; kind?: string }): Promise<AckResult> {
  const session = await requireSession();
  const before = new Date(String(input?.before));
  const kind = parseKind(input?.kind);
  if (!Number.isFinite(before.getTime()) || (input.kind != null && !kind)) return { ok: false, reason: "reload the page" };
  return run("ack-all", () => acknowledgeAll(getPool(), session.id, kind, new Date(), { before, excludeInbox: true }));
}
