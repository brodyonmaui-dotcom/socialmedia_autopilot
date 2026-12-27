// POST /app/media/upload/diary { lines } → 200: what the phone did while uploading (packages/media upload-diary.ts). Session-guarded.
import { requireSession } from "../../../../lib/auth/require.js";
import { getPool } from "../../../../lib/db.js";
import { handleDiary } from "../../../../lib/uploads/http.js";

export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  await requireSession();
  return handleDiary({ db: getPool() }, req);
}
