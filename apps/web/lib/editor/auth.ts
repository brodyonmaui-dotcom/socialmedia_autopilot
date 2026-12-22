// The one door Claude's cloud sessions use (docs/runbooks/cloud-editor.md). /app/api/editor/* carries no session and
// sits outside Caddy's basic auth, so every route must call this first. One long random token (EDITOR_API_TOKEN in
// .env), compared in constant time; unset or short = the whole API is off. The token opens nothing else in the app.
import { createHash, timingSafeEqual } from "node:crypto";

export const EDITOR_TOKEN_MIN = 32;
const digest = (s: string) => createHash("sha256").update(s).digest();

export const editorJson = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, no-store" } });

/** null = allowed; else the refusal to return. Never says why a token was wrong. */
export function editorRefusal(req: Request, env: Record<string, string | undefined> = process.env): Response | null {
  const token = env.EDITOR_API_TOKEN?.trim() ?? "";
  if (token.length < EDITOR_TOKEN_MIN) return editorJson(503, { error: "The cloud editor is off." });
  const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.get("authorization") ?? "");
  return m && timingSafeEqual(digest(m[1]!), digest(token)) ? null : editorJson(401, { error: "Not allowed." });
}
