// GET ?kind=clip|sound&id: a one-hour download link. Token-guarded (editorRoute), never cached.
import { editorFile } from "../../../../lib/editor/api.js";
import { editorRoute } from "../../../../lib/editor/route.js";

export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  return editorRoute(req, (d) => editorFile(d, req.url));
}
