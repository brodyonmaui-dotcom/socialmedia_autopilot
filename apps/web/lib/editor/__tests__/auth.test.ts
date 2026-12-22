import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isPublicPath } from "../../auth/middleware-logic.js";
import { editorRefusal } from "../auth.js";

const token = "t".repeat(20) + "-not-a-real-token-" + "x".repeat(20);
const req = (h?: string) => new Request("https://app.example.com/app/api/editor/state", h ? { headers: { authorization: h } } : {});

describe("editor API door", () => {
  it("off without a token, or with a short one, whatever is sent", () => {
    for (const t of [undefined, "", "   ", "short"]) expect(editorRefusal(req(`Bearer ${t ?? ""}`), { EDITOR_API_TOKEN: t })?.status).toBe(503);
  });
  it("only the exact token opens it", () => {
    const env = { EDITOR_API_TOKEN: token };
    expect(editorRefusal(req(`Bearer ${token}`), env)).toBeNull();
    for (const h of [undefined, "", "Bearer", `Bearer ${token}x`, `Bearer ${token.slice(1)}`, `Basic ${token}`, token]) expect(editorRefusal(req(h), env)?.status, String(h)).toBe(401);
  });
  it("only /api/editor skips the login, not its lookalikes", () => {
    expect(isPublicPath("/api/editor/state")).toBe(true);
    for (const p of ["/api", "/api/editorx", "/api/editor-admin", "/api/other"]) expect(isPublicPath(p), p).toBe(false);
  });
  // That every route there goes through this check is enforced in lib/auth/__tests__/guarded-pages.test.ts.
  it("the API code has no way to approve, schedule, publish or delete", () => {
    const api = readFileSync(new URL("../api.ts", import.meta.url), "utf8");
    expect(api).not.toMatch(/approveAndSchedule|applyCreatorLifecycle|deleteObject|batch_items \(|discardAutoEdit|insert into|delete from|update /);
  });
});
