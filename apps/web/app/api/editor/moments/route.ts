// POST { takes }: parts of his long talking videos that could stand alone, for him to pick from.
// Token-guarded (editorRoute).
import { editorMoments } from "../../../../lib/editor/api.js";
import { editorRoute } from "../../../../lib/editor/route.js";

export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  return editorRoute(req, (d) => editorMoments(d, req));
}
