/**
 * Starts an editing session right away, instead of at the next full run: the official "API trigger" of a Claude scheduled
 * task (https://platform.claude.com/docs/en/api/claude-code/routines-fire, still marked experimental there). The task's
 * id and its own token come from the server's env; the token can start that one task and nothing else. Not set = off,
 * and the hourly runs do the work as before. Server only; the token is never logged.
 */
import { claimStart, dropStart, editorRun, type StartSay } from "./cloud-queue.js";
import type { AutoEditDb } from "./sessions.js";

type Env = Record<string, string | undefined>;
const target = (env: Env) => {
  const id = env.EDITOR_START_ID?.trim() ?? "";
  const token = env.EDITOR_START_TOKEN?.trim() ?? "";
  return /^trig_[A-Za-z0-9]{8,64}$/.test(id) && token.length >= 20 ? { id, token } : null;
};
export const canStartEditor = (env: Env): boolean => target(env) !== null;

/** One request, no second try: the API has no way to tell a repeat from a new start. */
export async function fireEditor(env: Env, o: { fetch?: typeof fetch; timeoutMs?: number } = {}): Promise<{ ok: true } | { ok: false; why: string }> {
  const t = target(env);
  if (!t) return { ok: false, why: "not set up" };
  try {
    const r = await (o.fetch ?? fetch)(`https://api.anthropic.com/v1/claude_code/routines/${t.id}/fire`, {
      method: "POST",
      headers: { authorization: `Bearer ${t.token}`, "anthropic-version": "2023-06-01", "anthropic-beta": "experimental-cc-routine-2026-04-01", "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(o.timeoutMs ?? 20_000),
    });
    return r.ok ? { ok: true } : { ok: false, why: `it answered ${r.status}` };
  } catch (err) {
    // No answer in time may still have started one: it keeps counting, so there's no second session.
    return (err as Error).name === "TimeoutError" ? { ok: true } : { ok: false, why: (err as Error).name };
  }
}

/**
 * Something new is on Claude's list: starts a session unless one is at work, on its way or due in a few minutes.
 * `later` runs the request after the answer to the tap has gone out.
 */
export async function startEditor(db: AutoEditDb, o: { env: Env; timeZone: string; later: (f: () => Promise<void>) => void; now?: Date; fetch?: typeof fetch; log?: (l: string) => void }): Promise<StartSay | "off"> {
  if (!canStartEditor(o.env)) return "off";
  const now = o.now ?? new Date();
  const say = await claimStart(db, now, editorRun(now, o.timeZone));
  if (say === "go")
    o.later(async () => {
      const r = await fireEditor(o.env, { fetch: o.fetch });
      if (r.ok) return;
      (o.log ?? console.error)(`starting the editor failed: ${r.why}`);
      await dropStart(db, now);
    });
  return say;
}
