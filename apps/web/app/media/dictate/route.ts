// POST /app/media/dictate (body: WAV) → 200 { text }. Session-guarded.
import { requireSession } from "../../../lib/auth/require.js";
import { handleDictate, SPEECH_URL_DEFAULT } from "../../../lib/dictation/http.js";

export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  await requireSession();
  return handleDictate({ url: process.env.SPEECH_URL?.trim() || SPEECH_URL_DEFAULT }, req);
}
