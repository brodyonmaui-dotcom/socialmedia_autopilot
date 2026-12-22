// POST: give up on an unfinished hand-in. Token-guarded (editorRoute), never cached.
import { editorCancel } from "../../../../../../lib/editor/api.js";
import { editorRoute } from "../../../../../../lib/editor/route.js";

export const dynamic = "force-dynamic";

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await ctx.params;
  return editorRoute(req, (d) => editorCancel(d, id));
}
