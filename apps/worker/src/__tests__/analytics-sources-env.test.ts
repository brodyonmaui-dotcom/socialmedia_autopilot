import { describe, expect, it } from "vitest";
import { accountPlatforms, analyticsSourcesFromEnv } from "../jobs/account-ingest.js";

describe("analyticsSourcesFromEnv", () => {
  it("TikTok only with ZERNIO_ANALYTICS=1; partial YT creds are ignored", () => {
    expect(analyticsSourcesFromEnv({ ZERNIO_API_KEY: "k" } as NodeJS.ProcessEnv)).toEqual({});
    expect(analyticsSourcesFromEnv({ ZERNIO_API_KEY: "k", ZERNIO_ANALYTICS: "1" } as NodeJS.ProcessEnv).tiktok).toEqual({ apiKey: "k" });
    expect(analyticsSourcesFromEnv({ GOOGLE_CLIENT_ID: "c" } as NodeJS.ProcessEnv).youtube).toBeUndefined();
  });
  it("Instagram needs IG_USER_ID for the account ingest", () => {
    expect(accountPlatforms(analyticsSourcesFromEnv({ META_ACCESS_TOKEN: "t" } as NodeJS.ProcessEnv))).toEqual([]);
    expect(accountPlatforms(analyticsSourcesFromEnv({ META_ACCESS_TOKEN: "t", IG_USER_ID: "1" } as NodeJS.ProcessEnv))).toEqual(["instagram"]);
  });
});
