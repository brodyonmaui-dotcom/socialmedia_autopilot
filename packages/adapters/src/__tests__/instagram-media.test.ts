import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { downloadMediaUrl, DownloadRefusedError, DownloadUnknownError, IG_CATCHUP_FIELDS, listOwnReels, parseOwnReel } from "../instagram-media.js";
import { fetchZernioTikTokHistory } from "../zernio-history.js";
import type { FetchLike } from "../http.js";
import { fixture, json } from "./helpers.js";

/** F28: the own-reels listing (fake Graph) and the same-run download (fake CDN). No network. */
const noSleep = async () => {};
const cfg = (fetch: FetchLike, o: object = {}) => ({ accessToken: "EAAfaketoken", igUserId: "17841400000000000", fetch, since: new Date("2026-11-01T00:00:00Z"), sleep: noSleep, ...o });
const dir = mkdtempSync(join(tmpdir(), "igm-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("listOwnReels", () => {
  it("requests the catch-up fields with the token in a header, keeps REELS only, parses audio type / feed / file", async () => {
    const calls: Array<{ url: string; auth: string | null }> = [];
    const f: FetchLike = async (url, init) => {
      calls.push({ url, auth: new Headers(init?.headers).get("authorization") });
      return calls.length === 1 ? json(fixture("ig-catchup-media")) : json({ data: [] });
    };
    const r = await listOwnReels(cfg(f));
    expect(calls[0]!.url).toContain(`fields=${IG_CATCHUP_FIELDS}`);
    expect(calls[0]!.url).toContain("limit=50");
    expect(calls[0]!.url).not.toContain("EAAfaketoken");
    expect(calls[0]!.auth).toBe("Bearer EAAfaketoken");
    expect(calls[1]!.url).toContain("after=QVFIUafter1"); // paged by the cursor, never by following `next`
    expect(r.stoppedBy).toBeNull();
    expect(r.reels.map((x) => [x.id, x.audioType, x.sharedToFeed, x.hasFile])).toEqual([
      ["17900000000000003", "ORIGINAL_SOUND", true, true],
      ["17900000000000002", "MUSIC", false, true],
      ["17900000000000001", "MUSIC", true, false],
    ]);
    expect(r.reels[0]!.timestamp).toBe("2026-11-28T17:02:11.000Z");
    expect(r.reels[2]!.mediaUrl).toBeNull();
  });

  it("keeps what is newer than `since` and stops after a page where nothing is (one older item doesn't stop it)", async () => {
    const page = (ids: Array<[string, string]>, more: boolean) =>
      json({
        data: ids.map(([id, ts]) => ({ ...fixture("ig-catchup-media").data[0], id, timestamp: ts })),
        ...(more ? { paging: { cursors: { after: `c${ids[0]![0]}` }, next: "https://graph.facebook.com/next" } } : {}),
      });
    let n = 0;
    const f: FetchLike = async () => {
      n++;
      // Page 1: a pinned OLD reel on top, then new ones. Page 2: one new, one old. Page 3: all old. Page 4: never read.
      if (n === 1) return page([["101", "2026-10-01T00:00:00Z"], ["102", "2026-11-28T00:00:00Z"], ["103", "2026-11-27T00:00:00Z"]], true);
      if (n === 2) return page([["104", "2026-11-20T00:00:00Z"], ["105", "2026-11-10T00:00:00Z"]], true);
      if (n === 3) return page([["106", "2026-11-09T00:00:00Z"], ["107", "2026-11-05T00:00:00Z"]], true);
      return page([["108", "2026-11-30T00:00:00Z"]], false);
    };
    const r = await listOwnReels(cfg(f, { since: new Date("2026-11-15T00:00:00Z") }));
    expect(r.reels.map((x) => x.id)).toEqual(["102", "103", "104"]);
    expect(r.requests).toBe(3);
    expect(r.stoppedBy).toBeNull();
  });

  it("throttling codes end the listing with what was read; the request cap too", async () => {
    let n = 0;
    const f: FetchLike = async () => (++n === 1 ? json(fixture("ig-catchup-media")) : json({ error: { code: 4, message: "Application request limit reached" } }, 400));
    const r = await listOwnReels(cfg(f));
    expect(r).toMatchObject({ stoppedBy: "rate-limit" });
    expect(r.reels).toHaveLength(3);
    const capped = await listOwnReels(cfg(async () => json(fixture("ig-catchup-media")), { maxRequests: 1 }));
    expect(capped.stoppedBy).toBe("budget");
  });

  it("network errors and 5xx are retried (bounded); then an error, never a hang", async () => {
    let n = 0;
    const flaky: FetchLike = async () => {
      n++;
      if (n === 1) throw new TypeError("fetch failed");
      if (n === 2) return json({}, 502);
      return json({ data: [] });
    };
    expect((await listOwnReels(cfg(flaky))).stoppedBy).toBeNull();
    expect(n).toBe(3);
    let m = 0;
    const dead: FetchLike = async () => {
      m++;
      throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
    };
    const r = await listOwnReels(cfg(dead));
    expect(r.stoppedBy).toBe("error");
    expect(m).toBe(3);
  });

  it("a Graph version without media_audio_type: retried once without it, audio unknown", async () => {
    const urls: string[] = [];
    const f: FetchLike = async (url) => {
      urls.push(url);
      if (url.includes("media_audio_type")) return json({ error: { code: 100, message: "(#100) Tried accessing nonexisting field (media_audio_type)" } }, 400);
      return json({ data: [{ ...fixture("ig-catchup-media").data[0], media_audio_type: undefined }] });
    };
    const r = await listOwnReels(cfg(f));
    expect(r.audioField).toBe(false);
    expect(r.reels).toHaveLength(1);
    expect(r.reels[0]!.audioType).toBeNull();
    expect(urls).toHaveLength(2);
  });

  it("parseOwnReel drops unusable rows", () => {
    expect(parseOwnReel({ id: "abc", media_product_type: "REELS" })).toBeNull();
    expect(parseOwnReel({ id: "1", permalink: "https://evil.example/x", timestamp: "2026-11-01T00:00:00Z", media_product_type: "REELS" })).toBeNull();
  });
});

describe("downloadMediaUrl (same run, temp file, link never in an error)", () => {
  const url = "https://cdn.example.invalid/video/3.mp4?sig=SECRETSIG";
  it("streams to the file", async () => {
    const to = join(dir, "ok.mp4");
    const r = await downloadMediaUrl(url, to, { fetch: async () => new Response(new Uint8Array([1, 2, 3, 4]), { headers: { "content-type": "video/mp4", "content-length": "4" } }), sleep: noSleep });
    expect(r.bytes).toBe(4);
    expect([...readFileSync(to)]).toEqual([1, 2, 3, 4]);
  });

  it("a timeout / network error is unknown: bounded retries, partial file removed, the URL never in the message", async () => {
    const to = join(dir, "t.mp4");
    let n = 0;
    const err = await downloadMediaUrl(url, to, {
      fetch: async () => {
        n++;
        throw Object.assign(new Error(`connect timeout ${url}`), { name: "TimeoutError" });
      },
      sleep: noSleep,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(DownloadUnknownError);
    expect(n).toBe(3);
    expect(String(err.message)).not.toContain("SECRETSIG");
    expect(String(err.message)).not.toContain("cdn.example");
    expect(existsSync(to)).toBe(false);
  });

  it("a short body is unknown (retried); an expired link (403) is refused at once", async () => {
    const to = join(dir, "s.mp4");
    let n = 0;
    const short = await downloadMediaUrl(url, to, { fetch: async () => (n++, new Response(new Uint8Array([1, 2]), { headers: { "content-type": "video/mp4", "content-length": "10" } })), sleep: noSleep }).catch((e) => e);
    expect(short).toBeInstanceOf(DownloadUnknownError);
    expect(n).toBe(3);
    expect(existsSync(to)).toBe(false);
    let m = 0;
    const gone = await downloadMediaUrl(url, to, { fetch: async () => (m++, new Response("nope", { status: 403 })), sleep: noSleep }).catch((e) => e);
    expect(gone).toBeInstanceOf(DownloadRefusedError);
    expect(m).toBe(1);
    const html = await downloadMediaUrl(url, to, { fetch: async () => new Response("<html>", { headers: { "content-type": "text/html" } }), sleep: noSleep }).catch((e) => e);
    expect(html).toBeInstanceOf(DownloadRefusedError);
    const big = await downloadMediaUrl(url, to, { fetch: async () => new Response(new Uint8Array(10), { headers: { "content-type": "video/mp4" } }), maxBytes: 5, sleep: noSleep }).catch((e) => e);
    expect(big).toBeInstanceOf(DownloadRefusedError);
    expect(existsSync(to)).toBe(false);
  });
});

describe("fetchZernioTikTokHistory (moved from the backfill skill)", () => {
  it("merges synced history, the live 25 and Zernio's queue (failed ones dropped)", async () => {
    const f: FetchLike = async (url) => {
      if (url.includes("source=external")) return json({ posts: [{ _id: "z1", content: "Pull day", platforms: [{ platform: "tiktok", platformPostId: "t1", publishedAt: "2026-11-20T10:00:00Z" }] }] });
      if (url.includes("/accounts/")) return json({ posts: [{ id: "t2", message: "Leg day", createdTime: "2026-11-21T10:00:00Z" }] });
      return json({ posts: [{ _id: "q1", content: "Queued", scheduledFor: "2026-12-05T10:00:00Z", status: "scheduled" }, { _id: "q2", content: "Bad", status: "failed" }] });
    };
    const h = await fetchZernioTikTokHistory({ apiKey: "k", accountId: "acc", fetch: f });
    expect(h.ok).toBe(true);
    expect(h.posts.map((p) => [p.id, p.via])).toEqual([["t1", "platform"], ["t2", "platform"], ["q1", "zernio-queue"]]);
    expect(h.coverageFrom).toBeUndefined();
  });

  it("history unreadable + a full live list → coverage from the oldest live post; nothing readable → ok false", async () => {
    const live = Array.from({ length: 25 }, (_, i) => ({ id: `t${i}`, message: "x", createdTime: `2026-11-${String(i + 2).padStart(2, "0")}T10:00:00Z` }));
    const f: FetchLike = async (url) => (url.includes("source=external") ? json({ error: { message: "nope" } }, 500) : url.includes("/accounts/") ? json({ posts: live }) : json({ posts: [] }));
    const h = await fetchZernioTikTokHistory({ apiKey: "k", accountId: "acc", fetch: f });
    expect(h.coverageFrom).toBe("2026-11-02T10:00:00Z");
    const down = await fetchZernioTikTokHistory({ apiKey: "k", accountId: "acc", fetch: async () => { throw new TypeError("fetch failed"); } });
    expect(down.ok).toBe(false);
  });
});
