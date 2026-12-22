// GET: where a handed-in edit is. Token-guarded (editorRoute), never cached.
import { editorEditStatus } from "../../../../../lib/editor/api.js";
import { editorRoute } from "../../../../../lib/editor/route.js";

export const dynamic = "force-dynamic";

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await ctx.params;
  return editorRoute(req, (d) => editorEditStatus(d, id));
}
