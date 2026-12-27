// The upload diary (server only): what the creator's phone did while uploading, a line at a time, for finding out why
// something didn't work without asking him for screenshots. File names, sizes, times and error names; nothing else. One
// settings row, the newest lines only.
import { changeSettingRow, readSettingRow } from "@autopilot/media/src/settings-row.js";
import type { Queryable } from "./data.js";

export const DIARY_KEY = "upload_diary";
export const DIARY_KEEP = 400;
const LINES_MAX = 100;
const LINE_CHARS = 3000;

export type DiaryLine = { at: string; what: string } & Record<string, unknown>;
const isLine = (l: unknown): l is DiaryLine => {
  const x = l as DiaryLine | null;
  return !!x && typeof x === "object" && !Array.isArray(x) && typeof x.at === "string" && Number.isFinite(Date.parse(x.at)) && typeof x.what === "string" && x.what.length <= 60 && JSON.stringify(x).length <= LINE_CHARS;
};

/** false = not a list of lines. Lines that are too long are left out. */
export async function addDiary(db: Queryable, lines: unknown): Promise<boolean> {
  if (!Array.isArray(lines) || lines.length > LINES_MAX) return false;
  const good = lines.filter(isLine);
  if (good.length) await changeSettingRow(db, DIARY_KEY, (v) => ({ value: [...(Array.isArray(v) ? v : []), ...good].slice(-DIARY_KEEP), out: null }));
  return true;
}
export async function readDiary(db: Queryable): Promise<DiaryLine[]> {
  const v = await readSettingRow(db, DIARY_KEY);
  return Array.isArray(v) ? v.filter(isLine) : [];
}
