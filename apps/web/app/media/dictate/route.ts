// POST /app/media/dictate (body: WAV) → 200 { text }. GET → loads the speech model ahead of time. Session-guarded.
import { requireSession } from "../../../lib/auth/require.js";
import { handleDictate, SPEECH_URL_DEFAULT, warmDictate } from "../../../lib/dictation/http.js";

export const dynamic = "force-dynamic";

const url = () => process.env.SPEECH_URL?.trim() || SPEECH_URL_DEFAULT;

export async function GET(): Promise<Response> {
  await requireSession();
  return warmDictate({ url: url() });
}

export async function POST(req: Request): Promise<Response> {
  await requireSession();
  return handleDictate({ url: url() }, req);
}
