/** Server-only: something for Claude to do, so an editing session starts now instead of at the next full run (when that's set up). */
import { startEditor } from "@autopilot/media/src/editor-start.js";
import { after } from "next/server";
import { creatorZone } from "../calendar/load.js";
import { getPool } from "../db.js";

/** Never spoils what he just did: without it the next run picks the work up. */
export async function editorNow(): Promise<Awaited<ReturnType<typeof startEditor>>> {
  return startEditor(getPool(), { env: process.env, timeZone: creatorZone().timeZone, later: (f) => after(f) }).catch((err: unknown) => {
    console.error(`starting the editor failed: ${(err as Error).name}`);
    return "off" as const;
  });
}
