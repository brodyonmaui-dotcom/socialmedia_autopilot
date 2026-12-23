// GET ?id=: what an earlier session heard in a clip, with word times. Token-guarded (editorRoute).
import { editorWords } from "../../../../lib/editor/api.js";
import { editorRoute } from "../../../../lib/editor/route.js";

export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  return editorRoute(req, (d) => editorWords(d, req.url));
}
