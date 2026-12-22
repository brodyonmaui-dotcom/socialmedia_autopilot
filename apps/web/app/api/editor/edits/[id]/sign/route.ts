// POST { parts }: upload links for an open hand-in. Token-guarded (editorRoute), never cached.
import { editorSign } from "../../../../../../lib/editor/api.js";
import { editorRoute } from "../../../../../../lib/editor/route.js";

export const dynamic = "force-dynamic";

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await ctx.params;
  return editorRoute(req, (d) => editorSign(d, id, req));
}
