// GET: the last uploads and what his phone did meanwhile, to find out why one didn't work. Token-guarded (editorRoute).
import { editorUploads } from "../../../../lib/editor/api.js";
import { editorRoute } from "../../../../lib/editor/route.js";

export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  return editorRoute(req, (d) => editorUploads(d));
}
