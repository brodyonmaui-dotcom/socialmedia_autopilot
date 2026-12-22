import { describe, expect, it } from "vitest";
import { parsePushLast, pushLastLine, serverPushKey } from "../status.js";

const KEY = "B" + "A".repeat(86);
const last = (o: object) => parsePushLast({ at: "2026-12-22T16:04:00.000Z", test: false, sent: 0, revoked: 0, failed: 0, codes: [], ...o });

describe("what the server knows about phone notifications", () => {
  it("gives the public key only when the worker can really send", () => {
    const env = { VAPID_PUBLIC_KEY: KEY, VAPID_PRIVATE_KEY: "p", VAPID_SUBJECT: "https://app.example.com" };
    expect(serverPushKey(env)).toBe(KEY);
    for (const k of Object.keys(env)) expect(serverPushKey({ ...env, [k]: " " }), k).toBeNull();
    expect(serverPushKey({ ...env, VAPID_PUBLIC_KEY: "short" })).toBeNull();
  });
  it("says how the last one went, and what to do when it didn't arrive", () => {
    expect(pushLastLine(null, "UTC")).toBeNull();
    expect(pushLastLine(last({ sent: 1 }), "UTC")).toMatch(/^Last one sent Dec 22, 4:04\sPM\.$/);
    expect(pushLastLine(last({ sent: 1, test: true }), "UTC")).toMatch(/\(a test\)\.$/);
    expect(pushLastLine(last({ failed: 1, codes: [403] }), "UTC")).toMatch(/didn't get through \(error 403\)\. Turn them off and on/);
    expect(pushLastLine(last({ revoked: 1 }), "UTC")).toMatch(/had dropped the app/);
    expect(pushLastLine(last({}), "UTC")).toMatch(/no phone to go to/);
  });
  it("reads a broken setting as nothing", () => {
    for (const bad of [undefined, null, {}, { at: "soon" }, "x"]) expect(parsePushLast(bad)).toBeNull();
    expect(last({ sent: "2", codes: ["x", 500] })).toMatchObject({ sent: 0, codes: [500] });
  });
});
