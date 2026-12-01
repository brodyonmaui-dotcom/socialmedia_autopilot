// GET /app/media/upload/<uploadId>/parts → 200 { partSize, parts: [{ n, size }] }: the parts R2 already holds, so a
// resumed upload (after the screen locked) sends only the missing ones (S1.3). Session-guarded.
import { requireSession } from "../../../../../lib/auth/require.js";
import { getPool } from "../../../../../lib/db.js";
import { uploadDirect, uploadStorage } from "../../../../../lib/uploads/env.js";
import { handleParts } from "../../../../../lib/uploads/http.js";

export const dynamic = "force-dynamic";

export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  await requireSession();
  const { id } = await ctx.params;
  return handleParts({ db: getPool(), storage: uploadStorage(), direct: uploadDirect() }, id);
}
