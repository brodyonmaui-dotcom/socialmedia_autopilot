import { classifyFailure, DEFAULT_RETRY_POLICY } from "@autopilot/core";
import { describe, expect, it } from "vitest";
import { PlatformRequestError } from "../http.js";
import { createInstagramAdapter } from "../instagram.js";
import { fixture, hasLocationKey, json, router, samplePost, type Route } from "./helpers.js";

const cfg = { accessToken: "page-token", igUserId: "1784", pollIntervalMs: 0, maxPolls: 3 };
const isCreate = (u: string, i?: RequestInit) => u.endsWith("/1784/media") && i?.method === "POST";
const isStatus = (u: string) => /\/17900000000000001\?fields=status_code/.test(u);
const isPublish = (u: string) => u.endsWith("/1784/media_publish");
const isPermalink = (u: string) => /\/17944070922377356\?fields=permalink/.test(u);
const isList = (u: string) => /\/1784\/media\?fields=/.test(u);

describe("createInstagramAdapter", () => {
  it("plain reel: create container → poll until FINISHED → media_publish → permalink", async () => {
    let polls = 0;
    const r = router([
      [isCreate, () => json(fixture("ig-container-created"))],
      [isStatus, () => json(fixture(++polls < 2 ? "ig-status-in-progress" : "ig-status-finished"))],
      [isPublish, () => json(fixture("ig-publish"))],
      [isPermalink, () => json(fixture("ig-media-permalink"))],
    ]);
    const result = await createInstagramAdapter({ ...cfg, fetch: r.fetch }).publish(samplePost);
    expect(result).toEqual({ platformPostId: "17944070922377356", platformPostUrl: "https://www.instagram.com/reel/ABC123/", trialFellBack: false, flags: [] });
    const create = r.calls[0]!;
    expect(create.url).toBe("https://graph.facebook.com/v25.0/1784/media");
    expect(create.form).toEqual({ media_type: "REELS", video_url: samplePost.mediaUrl, caption: samplePost.caption, share_to_feed: "true" });
    expect(create.headers.authorization).toBe("Bearer page-token");
    expect(polls).toBe(2);
    expect(r.calls.find((c) => isPublish(c.url))!.form).toEqual({ creation_id: "17900000000000001" });
    expect(r.calls.some((c) => hasLocationKey(c.form) || /location_id/.test(c.url))).toBe(false);
  });

  it("the cover he saw in Review goes along in milliseconds; a refused one never costs the post", async () => {
    const rest = [
      [isStatus, () => json(fixture("ig-status-finished"))],
      [isPublish, () => json(fixture("ig-publish"))],
      [isPermalink, () => json(fixture("ig-media-permalink"))],
    ] as Parameters<typeof router>[0];
    const ok = router([[isCreate, () => json(fixture("ig-container-created"))], ...rest]);
    await createInstagramAdapter({ ...cfg, fetch: ok.fetch }).publish({ ...samplePost, coverS: 1.234 });
    expect(ok.calls[0]!.form!.thumb_offset).toBe("1234");

    let creates = 0;
    const refused = (code: number) => router([[isCreate, () => (++creates === 1 ? json({ error: { message: "Invalid parameter", code } }, 400) : json(fixture("ig-container-created")))], ...rest]);
    const r = refused(100);
    expect((await createInstagramAdapter({ ...cfg, fetch: r.fetch }).publish({ ...samplePost, coverS: 2 })).platformPostId).toBe("17944070922377356");
    expect(creates).toBe(2);
    expect(r.calls[1]!.form).not.toHaveProperty("thumb_offset");
    expect(r.calls.filter((c) => isPublish(c.url))).toHaveLength(1);

    creates = 0; // a trial reel keeps being one
    const trial = refused(100);
    expect((await createInstagramAdapter({ ...cfg, fetch: trial.fetch }).publish({ ...samplePost, coverS: 2, trial: { graduationStrategy: "MANUAL" } })).trialFellBack).toBe(false);
    expect(trial.calls[1]!.form).toHaveProperty("trial_params");
    expect(trial.calls[1]!.form).not.toHaveProperty("thumb_offset");

    creates = 0; // any other refusal is not about the cover
    await expect(createInstagramAdapter({ ...cfg, fetch: refused(4).fetch }).publish({ ...samplePost, coverS: 2 })).rejects.toBeInstanceOf(PlatformRequestError);
    expect(creates).toBe(1);
  });

  it("trial reel: sends trial_params; a 2207081 refusal falls back to a plain reel and flags it", async () => {
    const r = router([
      [(u, i) => isCreate(u, i) && new URLSearchParams(i!.body as URLSearchParams).has("trial_params"), () => json(fixture("ig-trial-refused"), 400)],
      [isCreate, () => json(fixture("ig-container-created"))],
      [isStatus, () => json(fixture("ig-status-finished"))],
      [isPublish, () => json(fixture("ig-publish"))],
      [isPermalink, () => json(fixture("ig-media-permalink"))],
    ]);
    const result = await createInstagramAdapter({ ...cfg, fetch: r.fetch }).publish({ ...samplePost, trial: { graduationStrategy: "MANUAL" } });
    expect(result.trialFellBack).toBe(true);
    expect(result.flags).toEqual(["trial refused: posted as a regular reel"]);
    expect(r.calls[0]!.form!.trial_params).toBe(JSON.stringify({ graduation_strategy: "MANUAL" }));
    expect(r.calls[1]!.form).not.toHaveProperty("trial_params");
  });

  it("a new try that Instagram refuses as a trial is not posted at all", async () => {
    const r = router([[isCreate, () => json(fixture("ig-trial-refused"), 400)]]);
    await expect(createInstagramAdapter({ ...cfg, fetch: r.fetch }).publish({ ...samplePost, trial: { graduationStrategy: "MANUAL", only: true } })).rejects.toThrow("Nothing was posted");
    expect(r.calls).toHaveLength(1);
  });

  it("trial accepted: no fallback, trialFellBack false", async () => {
    const r = router([
      [isCreate, () => json(fixture("ig-container-created"))],
      [isStatus, () => json(fixture("ig-status-finished"))],
      [isPublish, () => json(fixture("ig-publish"))],
      [isPermalink, () => json(fixture("ig-media-permalink"))],
    ]);
    const result = await createInstagramAdapter({ ...cfg, fetch: r.fetch }).publish({ ...samplePost, trial: { graduationStrategy: "SS_PERFORMANCE" } });
    expect(result.trialFellBack).toBe(false);
    expect(r.calls.filter((c) => isCreate(c.url, { method: c.method }))).toHaveLength(1);
  });

  it("a non-trial container rejection is a retryable PlatformRequestError, not a fallback", async () => {
    const r = router([[isCreate, () => json(fixture("ig-container-rejected"), 400)]]);
    await expect(createInstagramAdapter({ ...cfg, fetch: r.fetch }).publish(samplePost)).rejects.toMatchObject({ name: "PlatformRequestError", status: 400 });
  });

  it("container ERROR → plain Error (retry makes a fresh container); never calls media_publish", async () => {
    const r = router([
      [isCreate, () => json(fixture("ig-container-created"))],
      [isStatus, () => json(fixture("ig-status-error"))],
    ]);
    await expect(createInstagramAdapter({ ...cfg, fetch: r.fetch }).publish(samplePost)).rejects.toThrow(/ERROR/);
    expect(r.calls.some((c) => isPublish(c.url))).toBe(false);
  });

  it("the default waits end before the outbox's own deadline, so a slow container is retried instead of becoming 'unknown'", async () => {
    const r = router([
      [isCreate, () => json(fixture("ig-container-created"))],
      [isStatus, () => json(fixture("ig-status-in-progress"))],
    ]);
    let waited = 0;
    const sleep = async (ms: number) => void (waited += ms);
    await expect(createInstagramAdapter({ accessToken: "page-token", igUserId: "1784", fetch: r.fetch, sleep }).publish(samplePost)).rejects.toThrow(/still IN_PROGRESS/);
    expect(waited).toBeLessThanOrEqual(DEFAULT_RETRY_POLICY.publishTimeoutMs - 60_000);
  });

  it("still IN_PROGRESS after maxPolls → Error, no publish", async () => {
    const r = router([
      [isCreate, () => json(fixture("ig-container-created"))],
      [isStatus, () => json(fixture("ig-status-in-progress"))],
    ]);
    await expect(createInstagramAdapter({ ...cfg, fetch: r.fetch }).publish(samplePost)).rejects.toThrow(/still IN_PROGRESS after 3 polls/);
    expect(r.calls.filter((c) => isStatus(c.url))).toHaveLength(4);
    expect(r.calls.some((c) => isPublish(c.url))).toBe(false);
  });

  it("refuses more than 5 hashtags before any network call (NonRetryable)", async () => {
    const r = router([]);
    await expect(createInstagramAdapter({ ...cfg, fetch: r.fetch }).publish({ ...samplePost, caption: "x #a #b #c #d #e #f" })).rejects.toMatchObject({ name: "NonRetryableError" });
    expect(r.calls).toHaveLength(0);
  });

  // Only media_publish makes a reel public: a dropped connection before it is safe to try again, one during it is not.
  describe("network errors", () => {
    const drop = () => { throw new TypeError("fetch failed: https://graph.example/?access_token=SECRET"); };
    const created = [isCreate, () => json(fixture("ig-container-created"))] as Route;
    const finished = [isStatus, () => json(fixture("ig-status-finished"))] as Route;
    const run = (routes: Route[], post = samplePost, signal?: AbortSignal) => {
      const r = router(routes);
      return createInstagramAdapter({ ...cfg, fetch: r.fetch }).publish(post, { signal }).then(() => { throw new Error("expected a failure"); }, (err: Error) => ({ err, calls: r.calls }));
    };

    it("while the container is made (plain or trial) or checked: retried, nothing sent to media_publish, no address in the message", async () => {
      const trial = { ...samplePost, trial: { graduationStrategy: "MANUAL" as const } };
      for (const [routes, post] of [[[[isCreate, drop]], samplePost], [[[isCreate, drop]], trial], [[created, [isStatus, drop]], samplePost]] as Array<[Route[], typeof samplePost]>) {
        const { err, calls } = await run(routes, post);
        expect(classifyFailure(err)).toBe("rejected");
        expect(err.cause).toBeInstanceOf(TypeError);
        expect(err.message).toMatch(/nothing was posted/);
        expect(err.message).not.toMatch(/https?:|SECRET/);
        expect(calls.some((c) => isPublish(c.url))).toBe(false);
      }
    });

    it("during media_publish: the outcome stays unknown", async () => {
      const { err } = await run([created, finished, [isPublish, drop]]);
      expect(err).toBeInstanceOf(TypeError);
      expect(classifyFailure(err)).toBe("timeout");
    });

    it("the outbox's own deadline stays unknown, whatever error the stopped call gives", async () => {
      const ctl = new AbortController();
      const stop = (e: Error) => () => { ctl.abort(); throw e; };
      for (const e of [new DOMException("aborted", "AbortError"), new TypeError("terminated")]) {
        expect(classifyFailure((await run([[isCreate, stop(e)]], samplePost, ctl.signal)).err)).toBe("timeout");
      }
      const slow = Object.assign(new Error("timed out"), { name: "TimeoutError" });
      expect((await run([[isCreate, () => { throw slow; }]])).err).toBe(slow);
    });
  });

  it("findExisting matches a recent media by caption, else null", async () => {
    const r = router([[isList, () => json(fixture("ig-media-list"))]]);
    const adapter = createInstagramAdapter({ ...cfg, fetch: r.fetch });
    expect(await adapter.findExisting!(samplePost)).toEqual({ platformPostId: "17944070922377356", platformPostUrl: "https://www.instagram.com/reel/ABC123/" });
    expect(await adapter.findExisting!({ ...samplePost, caption: "something else" })).toBeNull();
    // Same caption but far from scheduled_for: not ours.
    expect(await adapter.findExisting!({ ...samplePost, scheduledFor: "2026-12-10T09:00:00Z" })).toBeNull();
  });

  it("findExisting matches after IG normalises the caption (whitespace, case, NFD emoji/accents) → no resend", async () => {
    const r = router([[isList, () => json(fixture("ig-media-list-normalised"))]]);
    const adapter = createInstagramAdapter({ ...cfg, fetch: r.fetch });
    const ours = { ...samplePost, caption: "Café pull day \u{1F642}\u200D\u2195\uFE0F\n#gym #gymbro".normalize("NFC") };
    expect(await adapter.findExisting!(ours)).toEqual({ platformPostId: "17944070922377399", platformPostUrl: "https://www.instagram.com/reel/NRM789/" });
    // Normalisation doesn't make different words match, and whitespace-only captions never match.
    expect(await adapter.findExisting!({ ...ours, caption: "Cafe pull day #gym #gymbro" })).toBeNull();
    expect(await adapter.findExisting!({ ...ours, caption: "   \n " })).toBeNull();
  });

  it("findExisting reads page 2 when page 1 has no match", async () => {
    const page1 = { data: [{ id: "1", caption: "other", timestamp: "2026-12-01T09:00:00+0000" }], paging: { cursors: { after: "CUR2" }, next: "https://graph.facebook.com/next" } };
    const page2 = { data: [{ id: "2", caption: samplePost.caption, permalink: "https://www.instagram.com/reel/P2/", timestamp: "2026-12-01T09:02:00+0000" }] };
    const r = router([[(u) => isList(u) && u.includes("after=CUR2"), () => json(page2)], [isList, () => json(page1)]]);
    const adapter = createInstagramAdapter({ ...cfg, fetch: r.fetch });
    expect(await adapter.findExisting!(samplePost)).toEqual({ platformPostId: "2", platformPostUrl: "https://www.instagram.com/reel/P2/" });
    expect(r.calls).toHaveLength(2);
  });

  it("findExisting stops after 2 pages", async () => {
    const page = { data: [{ id: "1", caption: "other", timestamp: "2026-12-01T09:00:00+0000" }], paging: { cursors: { after: "C" }, next: "https://graph.facebook.com/next" } };
    const r = router([[isList, () => json(page)]]);
    expect(await createInstagramAdapter({ ...cfg, fetch: r.fetch }).findExisting!(samplePost)).toBeNull();
    expect(r.calls).toHaveLength(2);
  });

  it("findExisting matches by the 60-char hashtag-free prefix when IG changed hashtags/emoji/line breaks", async () => {
    const long = "My lats are not a fan of this pull day, so today we go heavy on rows and then finish with arms";
    const igCaption = `${long.slice(0, 70)}\n\n\n\u{1F4AA}\n#gym #pull #back #rows #extra #more`;
    const data = [{ id: "7", caption: igCaption, permalink: "https://www.instagram.com/reel/PFX/", timestamp: "2026-12-01T10:00:00+0000" }];
    const r = router([[isList, () => json({ data })]]);
    const adapter = createInstagramAdapter({ ...cfg, fetch: r.fetch });
    expect(await adapter.findExisting!({ ...samplePost, caption: `${long} #gym #hypertrophy` })).toEqual({ platformPostId: "7", platformPostUrl: "https://www.instagram.com/reel/PFX/" });
    expect(await adapter.findExisting!({ ...samplePost, caption: "Totally different words here #gym" })).toBeNull();
  });

  it("findExisting throws (can't check) when the response has no data", async () => {
    const r = router([[isList, () => json({ error: { message: "Invalid OAuth access token", code: 190 } }, 400)]]);
    const adapter = createInstagramAdapter({ ...cfg, fetch: r.fetch });
    await expect(adapter.findExisting!(samplePost)).rejects.toBeInstanceOf(PlatformRequestError);
    const r2 = router([[isList, () => json({})]]);
    await expect(createInstagramAdapter({ ...cfg, fetch: r2.fetch }).findExisting!(samplePost)).rejects.toThrow(/can't check/);
  });

  it("findExisting: the same caption 5 days away is not ours", async () => {
    const data = [{ id: "9", caption: samplePost.caption, timestamp: "2026-12-06T09:00:00+0000" }];
    const r = router([[isList, () => json({ data })]]);
    expect(await createInstagramAdapter({ ...cfg, fetch: r.fetch }).findExisting!(samplePost)).toBeNull();
  });

  it("findExisting skips media ids already stored on another row (excludeIds): a shared caption never adopts the other post", async () => {
    const data = [
      { id: "OTHER", caption: samplePost.caption, permalink: "https://www.instagram.com/reel/O/", timestamp: "2026-12-01T09:00:00+0000" },
      { id: "OURS", caption: samplePost.caption, permalink: "https://www.instagram.com/reel/U/", timestamp: "2026-12-01T09:01:00+0000" },
    ];
    const r = router([[isList, () => json({ data })]]);
    const adapter = createInstagramAdapter({ ...cfg, fetch: r.fetch });
    expect(await adapter.findExisting!(samplePost, { excludeIds: new Set(["OTHER"]) })).toEqual({ platformPostId: "OURS", platformPostUrl: "https://www.instagram.com/reel/U/" });
    expect(await adapter.findExisting!(samplePost, { excludeIds: new Set(["OTHER", "OURS"]) })).toBeNull();
  });

  it("trial reel: a media_publish failure is ambiguous (trials may not list in /media) → TimeoutError-class, never a plain retry", async () => {
    const r = router([
      [isCreate, () => json(fixture("ig-container-created"))],
      [isStatus, () => json(fixture("ig-status-finished"))],
      [isPublish, () => json({ error: { message: "An unknown error occurred", code: 1 } }, 500)],
    ]);
    const adapter = createInstagramAdapter({ ...cfg, fetch: r.fetch });
    const err = await adapter.publish({ ...samplePost, trial: { graduationStrategy: "MANUAL" } }).catch((e) => e);
    expect(err.name).toBe("TimeoutError");
    expect(String(err.message)).toMatch(/trial/);
    // A plain reel keeps the old behaviour (retryable rejection; the existence check covers it).
    const plain = await adapter.publish(samplePost).catch((e) => e);
    expect(plain).toBeInstanceOf(PlatformRequestError);
  });

  it("trial reel that fell back to a regular reel: media_publish failure stays a plain rejection", async () => {
    const r = router([
      [(u, i) => isCreate(u, i) && new URLSearchParams(i!.body as URLSearchParams).has("trial_params"), () => json(fixture("ig-trial-refused"), 400)],
      [isCreate, () => json(fixture("ig-container-created"))],
      [isStatus, () => json(fixture("ig-status-finished"))],
      [isPublish, () => json({ error: { message: "An unknown error occurred", code: 1 } }, 500)],
    ]);
    const err = await createInstagramAdapter({ ...cfg, fetch: r.fetch }).publish({ ...samplePost, trial: { graduationStrategy: "MANUAL" } }).catch((e) => e);
    expect(err).toBeInstanceOf(PlatformRequestError);
  });

  it("trial reel: a network error on media_publish is still unknown-class", async () => {
    const r = router([
      [isCreate, () => json(fixture("ig-container-created"))],
      [isStatus, () => json(fixture("ig-status-finished"))],
      [isPublish, () => { throw new TypeError("fetch failed"); }],
    ]);
    const err = await createInstagramAdapter({ ...cfg, fetch: r.fetch }).publish({ ...samplePost, trial: { graduationStrategy: "MANUAL" } }).catch((e) => e);
    expect(err.name === "TimeoutError" || err instanceof TypeError).toBe(true);
  });
});
