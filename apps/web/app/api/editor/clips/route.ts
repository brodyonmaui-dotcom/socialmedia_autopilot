// GET ?days&type&used&limit: the clips an edit may be cut from. Token-guarded (editorRoute), never cached.
import { editorClips } from "../../../../lib/editor/api.js";
import { editorRoute } from "../../../../lib/editor/route.js";

export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  return editorRoute(req, (d) => editorClips(d, req.url));
}
