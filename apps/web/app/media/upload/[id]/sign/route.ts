// POST /app/media/upload/<uploadId>/sign { parts: [n, …] } → 200 { urls: [{ n, url }], ttlS }: presigned PUT URLs so the
// phone sends those parts straight to R2 (S1.3). The keys stay here; each URL is for one part and expires. Session-guarded.
import { requireSession } from "../../../../../lib/auth/require.js";
import { getPool } from "../../../../../lib/db.js";
import { uploadDirect, uploadStorage } from "../../../../../lib/uploads/env.js";
import { handleSign } from "../../../../../lib/uploads/http.js";

export const dynamic = "force-dynamic";

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  await requireSession();
  const { id } = await ctx.params;
  return handleSign({ db: getPool(), storage: uploadStorage(), direct: uploadDirect() }, id, req);
}
