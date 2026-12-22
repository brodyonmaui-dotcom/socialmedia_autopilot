// GET: the queue, the creator's notes, redos to do, what became of earlier edits. Token-guarded (editorRoute), never cached.
import { editorState } from "../../../../lib/editor/api.js";
import { editorRoute } from "../../../../lib/editor/route.js";

export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  return editorRoute(req, (d) => editorState(d));
}
