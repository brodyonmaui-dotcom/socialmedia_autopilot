// POST: how the work is going (a video begun, cut, checked; a session here or gone; a request that can't be made).
// Token-guarded (editorRoute).
import { editorProgress } from "../../../../lib/editor/api.js";
import { editorRoute } from "../../../../lib/editor/route.js";

export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  return editorRoute(req, (d) => editorProgress(d, req));
}
