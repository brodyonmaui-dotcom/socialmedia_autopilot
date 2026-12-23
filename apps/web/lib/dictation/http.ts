// POST /app/media/dictate, the core (server only): checks the recording and hands it to the speech container
// (infra/docker-compose.yml). The sound is never stored or logged, and neither are the words.
import { DICTATE_MAX_BYTES } from "./wav.js";

export const SPEECH_URL_DEFAULT = "http://speech:8090";
/** Three minutes of talking takes well under a minute; the speech container gives up by itself at 150 s. */
const TIMEOUT_MS = 160_000;

export interface DictateDeps {
  url: string;
  fetch?: typeof fetch;
  log?: (l: string) => void;
}
const json = (status: number, body: object) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

/** The box opened: the model loads while he starts talking. Best effort; the recording itself says so when speech is down. */
export async function warmDictate(d: DictateDeps): Promise<Response> {
  await (d.fetch ?? fetch)(`${d.url}/warm`, { method: "POST", signal: AbortSignal.timeout(3000) }).catch(() => null);
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}

export async function handleDictate(d: DictateDeps, req: Request): Promise<Response> {
  const tooLong = () => json(413, { error: "That recording is too long. Keep it under 3 minutes." });
  if (Number(req.headers.get("content-length") ?? 0) > DICTATE_MAX_BYTES) return tooLong();
  const body = await req.arrayBuffer();
  if (body.byteLength > DICTATE_MAX_BYTES) return tooLong();
  if (body.byteLength <= 44 || Buffer.from(body, 0, 4).toString("latin1") !== "RIFF") return json(400, { error: "The recording was empty. Try again." });
  let why: string;
  try {
    const r = await (d.fetch ?? fetch)(`${d.url}/transcribe`, { method: "POST", body, headers: { "Content-Type": "audio/wav" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const out = (await r.json().catch(() => null)) as { text?: unknown } | null;
    if (r.ok && typeof out?.text === "string") return json(200, { text: out.text.trim() });
    why = `answered ${r.status}`;
  } catch (err) {
    why = (err as Error).name;
  }
  (d.log ?? console.error)(`dictation failed: speech ${why}`);
  return json(502, { error: "Dictation isn't answering right now. Your keyboard's microphone works too." });
}
