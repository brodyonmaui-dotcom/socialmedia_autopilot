/** One settings row that both the creator (web) and an editing session change: read, change, write back. */
import type { AutoEditDb } from "./sessions.js";

export const readSettingRow = async (db: AutoEditDb, key: string): Promise<unknown> => (await db.query(`select value from settings where key = $1`, [key])).rows[0]?.value ?? null;

/** `fn` gets the stored value and returns the new one (null = leave it). Tried again when someone wrote in between, so neither change is lost. */
export async function changeSettingRow<T>(db: AutoEditDb, key: string, fn: (cur: unknown) => { value: unknown; out: T } | null): Promise<T | null> {
  for (let i = 0; i < 10; i++) {
    const row = (await db.query(`select value from settings where key = $1`, [key])).rows[0] as { value: unknown } | undefined;
    const next = fn(row?.value ?? null);
    if (!next) return null;
    const value = JSON.stringify(next.value);
    const w = row
      ? await db.query(`update settings set value = $2::jsonb, updated_at = now() where key = $1 and value = $3::jsonb returning key`, [key, value, JSON.stringify(row.value)])
      : await db.query(`insert into settings (key, value, updated_at) values ($1, $2::jsonb, now()) on conflict (key) do nothing returning key`, [key, value]);
    if (w.rows.length) return next.out;
  }
  throw new Error(`${key}: too many changes at once`);
}
