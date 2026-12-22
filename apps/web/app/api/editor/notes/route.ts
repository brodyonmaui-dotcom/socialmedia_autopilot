// POST { notes, examples }: one line per video a session looked at, and examples filed under the format they show.
// Token-guarded (editorRoute).
import { editorClipNotes } from "../../../../lib/editor/api.js";
import { editorRoute } from "../../../../lib/editor/route.js";

export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  return editorRoute(req, (d) => editorClipNotes(d, req));
}
