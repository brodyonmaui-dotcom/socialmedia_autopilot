/** Pure view logic for the Instagram "Catch up" card (F28). The steps mirror docs/runbooks/catchup.md exactly. */
import type { CatchupStatus } from "../settings/ig-catchup.js";

export interface CatchupStep {
  title: string;
  body: string;
  /** The command to copy (run on the server, in /opt/autopilot). */
  command?: string;
  /** Changes the database, storage or posts: needs the creator's OK before running. */
  changes: boolean;
}

const SQL = (key: string) =>
  `cd /opt/autopilot/infra && docker compose exec -T db psql -U autopilot -c "insert into settings (key, value) values ('${key}', 'true') on conflict (key) do update set value = excluded.value, updated_at = now()"`;

/** The six steps of docs/runbooks/catchup.md, in order. */
export function catchupSteps(): CatchupStep[] {
  return [
    { title: "Deploy and migrate (once)", body: "Back up, apply migration 0021, then rebuild the worker image (docker compose up -d --build). See the migrations and deploy runbooks.", changes: true },
    { title: "Probe (read-only)", body: "Lists your first 5 reels and downloads one to a temp file to check quality and watermark. Writes nothing. Look at: file yes/no, audio, resolution, watermark.", command: "cd /opt/autopilot && ./infra/probe.sh ig-media", changes: false },
    { title: "Set the probe flag (your call)", body: "Only after the probe looks right. Without it, apply and the daily run refuse.", command: SQL("ig_catchup_probe_ok"), changes: true },
    { title: "Plan (read-only)", body: "One table: each reel, its class, and the planned TikTok and YouTube date, then Check by hand and Needs your file.", command: "cd /opt/autopilot && ./infra/probe.sh catchup --plan", changes: false },
    { title: "Apply (drafts only)", body: "Downloads, cleans and drafts up to 10 reels, oldest first. Run it again for the rest. A re-run never makes a second copy.", command: "cd /opt/autopilot && ./infra/probe.sh catchup --apply --max 10", changes: true },
    { title: "Approve on the phone", body: "The drafts are in the calendar (a catch-up batch per week). Nothing goes out until you approve it. TikTok inbox drafts: add the sound in the app.", changes: false },
  ];
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The meta lines under the status rows. */
export function catchupSummary(s: CatchupStatus): { clipsMeta: string; tiktok: string; youtube: string } {
  const line = (d: { drafts: number; scheduled: number; posted: number }) => `${d.scheduled} scheduled · ${d.posted} posted`;
  return {
    clipsMeta: s.clips === 0 ? "None yet" : `${plural(s.clips, "clip")} in your library from Instagram`,
    tiktok: line(s.drafts.tiktok),
    youtube: line(s.drafts.youtube),
  };
}

/** "Mon, Dec 1, 4:10 AM" in the creator's zone (12-hour); "Never" when unknown. */
export function formatRun(iso: string | null, timeZone: string): string {
  if (!iso) return "Never";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "Never";
  try {
    return new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true, timeZone }).format(d);
  } catch {
    return "Never";
  }
}

/** Why the daily toggle is disabled (or null when it can be used). Turning OFF is always allowed. */
export function toggleBlock(probeOk: boolean, on: boolean): string | null {
  return !probeOk && !on ? "Locked until the probe flag is set (step 3). Run the probe and check it first." : null;
}
