// POST /app/media/upload/start → 200 { uploadId, partSize, direct, resumed? }: opens one upload (or goes on with one that broke off). Session-guarded.
import { requireSession } from "../../../../lib/auth/require.js";
import { getPool } from "../../../../lib/db.js";
import { uploadDirect, uploadStorage } from "../../../../lib/uploads/env.js";
import { handleStart } from "../../../../lib/uploads/http.js";

export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  await requireSession();
  return handleStart({ db: getPool(), storage: uploadStorage(), direct: uploadDirect() }, req);
}
