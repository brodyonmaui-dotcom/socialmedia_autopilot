// POST /app/media/upload/check { files: [{ name, size }] } → 200 [{ name, size, already, mediaId? }]. Session-guarded.
import { requireSession } from "../../../../lib/auth/require.js";
import { getPool } from "../../../../lib/db.js";
import { handleCheck } from "../../../../lib/uploads/http.js";

export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  await requireSession();
  return handleCheck({ db: getPool() }, req);
}
