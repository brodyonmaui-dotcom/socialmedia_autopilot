// POST { id, phrases }: keeps what was heard in a clip, so no other session has to listen to it again. Token-guarded (editorRoute).
import { editorSaveWords } from "../../../../../lib/editor/api.js";
import { editorRoute } from "../../../../../lib/editor/route.js";

export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  return editorRoute(req, (d) => editorSaveWords(d, req));
}
