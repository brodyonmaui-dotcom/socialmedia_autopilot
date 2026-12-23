// POST: one more sound (?name=&title=&use=, body = the file). Token-guarded (editorRoute), never cached.
import { editorAddSound } from "../../../../../lib/editor/api.js";
import { editorRoute } from "../../../../../lib/editor/route.js";

export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  return editorRoute(req, (d) => editorAddSound(d, req));
}
