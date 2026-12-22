// POST: all parts are in; the worker files the video in Review. Token-guarded (editorRoute), never cached.
import { editorComplete } from "../../../../../../lib/editor/api.js";
import { editorRoute } from "../../../../../../lib/editor/route.js";

export const dynamic = "force-dynamic";

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await ctx.params;
  return editorRoute(req, (d) => editorComplete(d, id));
}
