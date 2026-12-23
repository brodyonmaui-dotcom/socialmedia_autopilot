import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { S3Client } from "@aws-sdk/client-s3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isTransientStorageError, s3Storage, StorageStalledError } from "../storage.js";

/** The real AWS client against a local stub that stops, or only crawls. */
const IDLE = 400;
const dir = mkdtempSync(join(tmpdir(), "autopilot-stall-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("a transfer that stops moving", () => {
  let server: Server;
  let handle: (req: IncomingMessage, res: ServerResponse) => unknown = () => {};
  beforeAll(async () => {
    server = createServer((req, res) => void handle(req, res));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });
  const storage = (maxAttempts = 1) =>
    s3Storage(new S3Client({ region: "auto", endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, forcePathStyle: true, maxAttempts, credentials: { accessKeyId: "test", secretAccessKey: "test" } }), "media", IDLE);
  const failure = (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e);

  it("download: given up when the bytes stop, or never start; the error counts as transient", async () => {
    handle = (_q, res) => (res.writeHead(200, { "Content-Length": "1000" }), res.write("x".repeat(100)));
    const mid = await failure(storage().download("k", join(dir, "mid")));
    expect(mid).toBeInstanceOf(StorageStalledError);
    expect(isTransientStorageError(mid)).toBe(true);
    handle = () => {};
    expect(await failure(storage().download("k", join(dir, "never")))).toBeInstanceOf(StorageStalledError);
  });

  it("download: a slow one that keeps moving is left alone, however long it takes", async () => {
    handle = async (_q, res) => {
      res.writeHead(200, { "Content-Length": "80" });
      for (let i = 0; i < 8; i++) {
        res.write("0123456789");
        await sleep(IDLE / 4);
      }
      res.end();
    };
    await storage().download("k", join(dir, "slow"));
    expect(readFileSync(join(dir, "slow"), "utf8")).toBe("0123456789".repeat(8));
  });

  it("a missing object is still its own error, not a stall", async () => {
    handle = (_q, res) => (res.writeHead(404), res.end());
    const err = await failure(storage().download("k", join(dir, "none")));
    expect(err).not.toBeInstanceOf(StorageStalledError);
    expect(isTransientStorageError(err)).toBe(false);
    expect(existsSync(join(dir, "none"))).toBe(false);
  });

  it("upload: a PUT and a part that nobody reads are given up; one that is read slowly goes through", async () => {
    const file = join(dir, "up");
    writeFileSync(file, Buffer.alloc(24 * 1024 ** 2, 1));
    handle = (req) => req.pause();
    for (const send of [() => storage().upload("k", file, "video/mp4"), () => storage().uploadPart("k", "u", 1, Buffer.alloc(24 * 1024 ** 2))]) {
      const err = await failure(send());
      expect(err).toBeInstanceOf(StorageStalledError);
    }
    const t0 = Date.now();
    handle = (req, res) => {
      req.on("data", () => {
        req.pause();
        setTimeout(() => req.resume(), 3); // 64 KB at a time
      });
      req.on("end", () => (res.setHeader("ETag", '"e"'), res.end()));
    };
    expect(await storage().uploadPart("k", "u", 1, Buffer.alloc(24 * 1024 ** 2))).toBe('"e"');
    expect(Date.now() - t0).toBeGreaterThan(IDLE * 2);
  }, 20_000);

  it("transient: network codes, 5xx, slow-down; not a refusal or a plain error", () => {
    for (const e of [{ code: "ECONNRESET" }, { $metadata: { httpStatusCode: 503 } }, { $metadata: { httpStatusCode: 429 } }, { $response: { statusCode: 500 } }]) expect(isTransientStorageError(e)).toBe(true);
    for (const e of [null, new Error("x"), { code: "ENOSPC" }, { name: "NoSuchKey", $metadata: { httpStatusCode: 404 } }, { $metadata: { httpStatusCode: 403 } }]) expect(isTransientStorageError(e)).toBe(false);
  });
});
