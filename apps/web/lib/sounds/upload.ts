// POST /app/media/sound (him) and /app/api/editor/sounds/add (a session) ?name=<file name>&title=<his name for it>&use=<gym|talk|any>, body = the file (server only). One
// sound per request, so ten at once are ten small uploads and one bad file doesn't take the others with it.
import { isSoundUse } from "@autopilot/media/src/cloud-sounds.js";
import { SOUND_MAX_BYTES, TOO_BIG } from "./limits.js";
import { addSound, type Db } from "./sounds.js";

export interface SoundUploadDeps {
  db: Db;
  put: ((key: string, body: Uint8Array, contentType: string) => Promise<void>) | null;
  log?: (l: string) => void;
  /** Sent by a session, not by him: new sounds only (addSound). */
  session?: boolean;
}
const json = (status: number, body: object) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

export async function handleSoundUpload(d: SoundUploadDeps, req: Request): Promise<Response> {
  const q = new URL(req.url).searchParams;
  const use = q.get("use") ?? "any";
  if (!isSoundUse(use)) return json(400, { error: "Pick what it's for." });
  const says = Number(req.headers.get("content-length") ?? 0);
  if (says > SOUND_MAX_BYTES) return json(413, { error: TOO_BIG });
  try {
    const bytes = new Uint8Array(await req.arrayBuffer());
    // A body cut short on the way would be stored as a song that stops halfway.
    if (says && bytes.byteLength !== says) return json(400, { error: "The upload was cut off. Try again." });
    const r = await addSound(d.db, { fileName: (q.get("name") ?? "").slice(0, 300), name: q.get("title"), bytes, use, session: d.session }, d.put);
    return r.ok ? json(200, { id: r.id, already: r.already }) : json(422, { error: r.reason });
  } catch (err) {
    (d.log ?? console.error)(`sound upload failed: ${(err as Error).name}`);
    return json(500, { error: "The upload failed. Try again." });
  }
}
