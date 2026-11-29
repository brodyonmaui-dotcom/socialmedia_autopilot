// POST /app/media/upload/<uploadId>/complete: all parts in (checked against R2's ListParts) → 200 { status: "uploaded" } and the
// worker is woken at once (pg_notify). Session-guarded.
import { requireSession } from "../../../../../lib/auth/require.js";
import { getPool } from "../../../../../lib/db.js";
import { uploadDirect, uploadStorage } from "../../../../../lib/uploads/env.js";
import { handleComplete } from "../../../../../lib/uploads/http.js";

export const dynamic = "force-dynamic";

export async function POST(_req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  await requireSession();
  const { id } = await ctx.params;
  return handleComplete({ db: getPool(), storage: uploadStorage(), direct: uploadDirect() }, id);
}
