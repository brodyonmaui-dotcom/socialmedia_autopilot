// POST: check an edit and open its upload (checkOnly: check only). Token-guarded (editorRoute), never cached.
import { editorHandIn } from "../../../../lib/editor/api.js";
import { editorRoute } from "../../../../lib/editor/route.js";

export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  return editorRoute(req, (d) => editorHandIn(d, req));
}
