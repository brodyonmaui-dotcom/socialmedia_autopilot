// Instagram catch-up (F28) settings the web app may touch. The probe flag is the creator's call after reading the probe (docs/runbooks/catchup.md):
// this file NEVER writes it. The daily-auto flag (default off) can only be turned ON once the probe flag is true.
import type { Pool } from "pg";
import { getSetting, setSetting } from "@autopilot/db";
import { writeSettingsAudit } from "./audit.js";

/** Same keys as apps/worker/src/jobs/ig-catchup.ts. */
export const CATCHUP_PROBE_OK_KEY = "ig_catchup_probe_ok";
export const CATCHUP_AUTO_KEY = "ig_catchup_auto";
export const CATCHUP_STATE_KEY = "ig_catchup_state";

export interface NeedsFile {
  permalink: string;
  date: string;
  captionStart: string;
  why: string;
}

export interface CatchupStatus {
  probeOk: boolean;
  auto: boolean;
  lastRunAt: string | null;
  /** Clips the catch-up added to the library (media.source = 'ig-catchup'). */
  clips: number;
  drafts: Record<"tiktok" | "youtube", { drafts: number; scheduled: number; posted: number }>;
  needsFile: NeedsFile[];
  needsFileTotal: number;
  check: number | null;
}

const str = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");

/** The persisted state row, defensively read (anything malformed is empty). Pure. */
export function readState(raw: unknown): { lastRunAt: string | null; needsFile: NeedsFile[]; check: number | null } {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const list = Array.isArray(o.needsFile) ? o.needsFile : [];
  const needsFile = list
    .filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
    .map((x) => ({ permalink: str(x.permalink, 300), date: str(x.date, 10), captionStart: str(x.captionStart, 120), why: str(x.why, 160) }))
    .filter((x) => /^https:\/\/(www\.)?instagram\.com\//.test(x.permalink) || x.permalink === "");
  const counts = o.counts && typeof o.counts === "object" ? (o.counts as Record<string, unknown>) : {};
  return { lastRunAt: typeof o.lastRunAt === "string" ? o.lastRunAt : null, needsFile, check: typeof counts.check === "number" ? counts.check : null };
}

export async function loadCatchupStatus(pool: Pool): Promise<CatchupStatus> {
  const [probe, auto, state, clips, items] = await Promise.all([
    getSetting<unknown>(pool, CATCHUP_PROBE_OK_KEY),
    getSetting<unknown>(pool, CATCHUP_AUTO_KEY),
    getSetting<unknown>(pool, CATCHUP_STATE_KEY),
    pool.query(`select count(*)::int as n from media where source = 'ig-catchup'`),
    pool.query(
      `select bi.platform, bi.status, count(*)::int as n from batch_items bi join media m on m.id = bi.media_id
        where m.source = 'ig-catchup' and bi.platform in ('tiktok','youtube') group by bi.platform, bi.status`,
    ),
  ]);
  const s = readState(state);
  const drafts = { tiktok: { drafts: 0, scheduled: 0, posted: 0 }, youtube: { drafts: 0, scheduled: 0, posted: 0 } };
  for (const r of items.rows as Array<{ platform: "tiktok" | "youtube"; status: string; n: number }>) {
    const d = drafts[r.platform];
    if (r.status === "draft") d.drafts += r.n;
    else if (r.status === "approved" || r.status === "queued" || r.status === "publishing") d.scheduled += r.n;
    else if (r.status === "published") d.posted += r.n;
  }
  return {
    probeOk: probe === true,
    auto: auto === true,
    lastRunAt: s.lastRunAt,
    clips: Number(clips.rows[0]?.n ?? 0),
    drafts,
    needsFile: s.needsFile.slice(0, 10),
    needsFileTotal: s.needsFile.length,
    check: s.check,
  };
}

/** Turn the daily catch-up on/off. On is refused until the probe flag is set (the same rule the worker applies). */
export async function setCatchupAuto(pool: Pool, on: boolean): Promise<{ ok: true; after: boolean } | { ok: false; error: string }> {
  const before = (await getSetting<unknown>(pool, CATCHUP_AUTO_KEY)) === true;
  if (on === true && (await getSetting<unknown>(pool, CATCHUP_PROBE_OK_KEY)) !== true) {
    return { ok: false, error: "Run the probe and check it first (step 3 below). The daily catch-up stays off until then." };
  }
  if (before !== on) {
    await setSetting(pool, CATCHUP_AUTO_KEY, on === true);
    await writeSettingsAudit(pool, `Instagram daily catch-up: ${on ? "on" : "off"}`, "instagram");
  }
  return { ok: true, after: on === true };
}
