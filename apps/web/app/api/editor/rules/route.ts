// POST: the session's short rules, made of what the creator said. Token-guarded (editorRoute), never cached.
import { editorRules } from "../../../../lib/editor/api.js";
import { editorRoute } from "../../../../lib/editor/route.js";

export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  return editorRoute(req, (d) => editorRules(d, req));
}
