// GET: Sounds, and the example videos to study. Token-guarded (editorRoute), never cached.
import { editorSounds } from "../../../../lib/editor/api.js";
import { editorRoute } from "../../../../lib/editor/route.js";

export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  return editorRoute(req, (d) => editorSounds(d));
}
