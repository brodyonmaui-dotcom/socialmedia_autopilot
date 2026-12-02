// F28 Instagram catch-up from the command line. Runs in the worker image (ffmpeg, the database, R2), via infra/probe.sh:
//   ./infra/probe.sh ig-media                          probe gate: read-only, one temp download, nothing stored
//   ./infra/probe.sh catchup --plan [--since DATE]     read-only: reels → class → planned platforms and dates
//   ./infra/probe.sh catchup --apply [--max N] [--since DATE]
//                                                      downloads, ingests, drafts (ALL DRAFTS: approve on the phone);
//                                                      refuses unless settings.ig_catchup_probe_ok = true
// Never posts, never approves, never stores a media_url. Runbook: docs/runbooks/catchup.md.
import { createPool } from "@autopilot/db";
import { r2StorageFromEnv, setFfmpegCrossProcessLock } from "@autopilot/media";
import { pgFfmpegLock } from "../jobs/ffmpeg-lock.js";
import { formatCatchup, runIgCatchup, APPLY_MAX_DEFAULT, type IgCatchupDeps } from "../jobs/ig-catchup.js";
import { runIgMediaProbe } from "../jobs/ig-catchup-probe.js";

if (process.env.NODE_ENV !== "production") {
  const { existsSync } = await import("node:fs");
  // pnpm --filter runs this from apps/worker; the .env lives at the monorepo root.
  for (const file of [".env", "../../.env"]) {
    if (existsSync(file)) {
      process.loadEnvFile(file);
      break;
    }
  }
}

const argv = process.argv.slice(2).filter((a) => a !== "catchup");
const flag = (name: string): string | undefined => {
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1]!.startsWith("--") ? argv[i + 1] : undefined;
};
const USAGE = "usage: catchup ig-media | catchup --plan [--since YYYY-MM-DD] | catchup --apply [--max N] [--since YYYY-MM-DD]";

const instagram = process.env.META_ACCESS_TOKEN && process.env.IG_USER_ID ? { accessToken: process.env.META_ACCESS_TOKEN, igUserId: process.env.IG_USER_ID, graphVersion: process.env.META_GRAPH_VERSION || undefined } : null;

async function main(): Promise<number> {
  if (argv[0] === "ig-media") {
    // Its one ffmpeg pass waits for the worker's running ffmpeg (exclusive lock) when the database is reachable.
    const lockPool = process.env.DATABASE_URL ? createPool(process.env.DATABASE_URL) : null;
    lockPool?.on("error", () => {});
    if (lockPool) setFfmpegCrossProcessLock(pgFfmpegLock(lockPool, { exclusive: true }));
    const r = await runIgMediaProbe({ instagram }).finally(() => lockPool?.end());
    for (const l of r.lines) console.log(l);
    return r.ok ? 0 : 1;
  }
  const mode = argv.includes("--apply") ? "apply" : argv.includes("--plan") ? "plan" : null;
  if (!mode) {
    console.log(USAGE);
    return 1;
  }
  const sinceArg = flag("since");
  const since = sinceArg && /^\d{4}-\d{2}-\d{2}$/.test(sinceArg) ? new Date(`${sinceArg}T00:00:00Z`) : undefined;
  if (sinceArg && !since) {
    console.log(`--since must be YYYY-MM-DD. ${USAGE}`);
    return 1;
  }
  const maxArg = flag("max");
  const max = maxArg === undefined ? APPLY_MAX_DEFAULT : Number(maxArg);
  if (!Number.isInteger(max) || max < 1 || max > 200) {
    console.log(`--max must be 1-200. ${USAGE}`);
    return 1;
  }
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.log("catchup: DATABASE_URL is not set");
    return 1;
  }
  const pool = createPool(databaseUrl);
  pool.on("error", () => {});
  // This container is outside the worker's in-process gate: each ffmpeg step here takes the EXCLUSIVE lock, so it waits
  // for the worker's running ffmpeg and holds new ones off until it is done.
  setFfmpegCrossProcessLock(pgFfmpegLock(pool, { exclusive: true }));
  try {
    const deps: IgCatchupDeps = {
      db: pool,
      storage: r2StorageFromEnv(process.env),
      instagram,
      zernio: process.env.ZERNIO_API_KEY && process.env.ZERNIO_TIKTOK_ACCOUNT_ID ? { apiKey: process.env.ZERNIO_API_KEY, accountId: process.env.ZERNIO_TIKTOK_ACCOUNT_ID } : null,
      timeZone: process.env.TZ_CREATOR || undefined,
      log: (l) => console.log(l),
    };
    const r = await runIgCatchup(deps, { mode, max, ...(since ? { since } : {}) });
    for (const l of formatCatchup(r, deps.timeZone)) console.log(l);
    return r.refused ? 1 : 0;
  } finally {
    await pool.end();
  }
}

try {
  process.exitCode = await main();
} catch (err) {
  // Plain words only: never a URL, a token or a stack with paths.
  console.log(`catchup: FAIL ${(err as Error)?.name ?? "error"}: ${String((err as Error)?.message ?? err).split("\n")[0]!.replace(/https?:\/\/\S+/g, "<url>").slice(0, 160)}`);
  process.exitCode = 1;
}
