import { describe, expect, it } from "vitest";
import { fetchZernioPostStates, zernioPostState } from "../zernio-status.js";
import { fixture, json, router } from "./helpers.js";

const cfg = { apiKey: "sk_fake", accountId: "acct1" };
const row = (name: string) => {
  const p = fixture(name).post;
  return { ...p, _id: p.id };
};

describe("zernio post states (read-only)", () => {
  it("published / failed as in the recorded shapes; everything else is unknown, never failed", () => {
    expect(zernioPostState(row("zernio-post-published"))).toEqual({ state: "published" }); // its url is still empty
    expect(zernioPostState(row("zernio-post-failed"))).toEqual({ state: "failed", reason: "Duplicate content detected. Please change the caption or media." });
    expect(zernioPostState({ platforms: [{ platform: "tiktok", status: "failed", errorMessage: "Token expired" }] })).toEqual({ state: "failed", reason: "Token expired" });
    expect(zernioPostState({ platforms: [{ platform: "tiktok", status: "uploading" }] })).toEqual({ state: "unknown", status: "uploading" });
    expect(zernioPostState(row("zernio-post-scheduled"))).toEqual({ state: "unknown", status: "scheduled" });
    expect(zernioPostState({ status: "some-new-word" })).toEqual({ state: "unknown", status: "some-new-word" });
    for (const junk of [null, undefined, {}, { platforms: "x" }, { platforms: [null] }]) expect(zernioPostState(junk)).toEqual({ state: "unknown" });
  });

  it("keeps the public link only when it is a tiktok.com one", () => {
    const p = (platformPostUrl: unknown) => zernioPostState({ platforms: [{ platform: "tiktok", status: "published", platformPostUrl }] });
    expect(p("https://www.tiktok.com/@creator/video/7430000000000000000")).toEqual({ state: "published", url: "https://www.tiktok.com/@creator/video/7430000000000000000" });
    for (const bad of ["", "javascript:alert(1)", "https://tiktok.com.evil.invalid/x", 5]) expect(p(bad)).toEqual({ state: "published" });
  });

  it("only GETs the post list, stops once every id is found, at most 5 pages, and throws when it can't read", async () => {
    const filler = Array.from({ length: 50 }, (_, i) => ({ _id: `other-${i}`, status: "published" }));
    const r = router([[(u) => u.includes("/posts?"), (c) => json({ posts: c.url.includes("page=2") ? [row("zernio-post-failed"), ...filler.slice(1)] : filler })]]);
    const id = row("zernio-post-failed")._id as string;
    expect((await fetchZernioPostStates({ ...cfg, fetch: r.fetch }, [id])).get(id)).toMatchObject({ state: "failed" });
    expect(r.calls.map((c) => [c.method, c.url])).toEqual([1, 2].map((n) => ["GET", `https://zernio.com/api/v1/posts?accountId=acct1&page=${n}&limit=50&view=summary`]));
    r.calls.length = 0;
    expect((await fetchZernioPostStates({ ...cfg, fetch: r.fetch }, ["gone"])).size).toBe(0);
    expect(r.calls).toHaveLength(5);
    const down = router([[() => true, () => json({ error: "x" }, 500)]]);
    await expect(fetchZernioPostStates({ ...cfg, fetch: down.fetch }, [id])).rejects.toThrow("HTTP 500");
  });
});
