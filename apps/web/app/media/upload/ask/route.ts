// POST /app/media/upload/ask { uploadId, style, words } → 200 { listed }: what Claude should make of a video that's on its way, or just in. Session-guarded.
import { requireSession } from "../../../../lib/auth/require.js";
import { getPool } from "../../../../lib/db.js";
import { editorNow } from "../../../../lib/review/start-editor.js";
import { handleAsk } from "../../../../lib/uploads/http.js";

export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  await requireSession();
  return handleAsk({ db: getPool(), startEditor: editorNow }, req);
}
