import { createHash } from "node:crypto";
import { closeSync, ftruncateSync, mkdtempSync, openSync, rmSync, writeSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { S3Client } from "@aws-sdk/client-s3";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sha256File } from "../hash.js";
import { FILE_PART_BYTES, MULTIPART_FROM_BYTES, s3Storage, uploadFileInParts } from "../storage.js";

/** The real AWS client against a small local S3 stub: what goes over the wire, not what we think we sent. */
const MIB = 1024 ** 2;
const dir = mkdtempSync(join(tmpdir(), "autopilot-s3-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A sparse file with a few marks in it, so every part differs without writing it all. */
function bigFile(name: string, size: number): string {
  const p = join(dir, name);
  const fd = openSync(p, "w");
  ftruncateSync(fd, size);
  for (let at = 0; at < size; at += 7 * MIB) writeSync(fd, `mark-${at}`, at);
  writeSync(fd, "END", size - 3);
  closeSync(fd);
  return p;
}

describe("uploads from disk to S3", () => {
  let server: Server;
  let calls: string[] = [];
  let parts = new Map<number, { hash: string; size: number; body: Buffer }>();
  let completed: Buffer | null = null;
  let putSize = -1;
  let inFlight = 0;
  let maxInFlight = 0;
  /** Part n answers this status (once per entry). */
  let failPart = new Map<number, number[]>();

  beforeAll(async () => {
    server = createServer((req, res) => {
      const u = new URL(req.url!, "http://local");
      const n = Number(u.searchParams.get("partNumber") ?? 0);
      if (n) maxInFlight = Math.max(maxInFlight, ++inFlight);
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        const xml = (s: string) => (res.setHeader("Content-Type", "application/xml"), res.end(`<?xml version="1.0"?>${s}`));
        if (req.method === "POST" && u.searchParams.has("uploads")) return calls.push("create"), xml("<InitiateMultipartUploadResult><UploadId>up-1</UploadId></InitiateMultipartUploadResult>");
        if (req.method === "PUT" && n) {
          setTimeout(() => {
            inFlight--;
            const status = failPart.get(n)?.shift();
            calls.push(status ? `part ${n} -> ${status}` : `part ${n}`);
            if (status) return (res.statusCode = status), xml(`<Error><Code>${status === 403 ? "AccessDenied" : "InternalError"}</Code></Error>`);
            const hash = createHash("sha256").update(body).digest("hex");
            parts.set(n, { hash, size: body.length, body });
            res.setHeader("ETag", `"${hash.slice(0, 32)}"`);
            res.end();
          }, 5);
          return;
        }
        if (req.method === "POST" && u.searchParams.get("uploadId") === "up-1") {
          const listed = [...body.toString().matchAll(/<Part>(.*?)<\/Part>/gs)].map((m) => ({ n: Number(/<PartNumber>(\d+)/.exec(m[1]!)![1]), etag: /<ETag>(.*?)<\/ETag>/.exec(m[1]!)![1]!.replace(/&quot;|"/g, "") }));
          calls.push(`complete ${listed.map((p) => p.n).join(",")}`);
          if (listed.every((p) => parts.get(p.n)?.hash.startsWith(p.etag))) completed = Buffer.concat(listed.map((p) => parts.get(p.n)!.body));
          return xml("<CompleteMultipartUploadResult><ETag>x</ETag></CompleteMultipartUploadResult>");
        }
        if (req.method === "DELETE" && u.searchParams.get("uploadId") === "up-1") return calls.push("abort"), (res.statusCode = 204), res.end();
        if (req.method === "PUT") return calls.push("put"), (putSize = Number(req.headers["x-amz-decoded-content-length"] ?? body.length)), res.setHeader("ETag", '"x"'), res.end();
        res.statusCode = 400;
        res.end();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  });
  afterAll(() => void server.close());
  beforeEach(() => {
    calls = [];
    parts = new Map();
    completed = null;
    putSize = -1;
    inFlight = maxInFlight = 0;
    failPart = new Map();
  });
  const storage = () =>
    s3Storage(new S3Client({ region: "auto", endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, forcePathStyle: true, credentials: { accessKeyId: "test", secretAccessKey: "test" } }), "media");

  it("a file over the limit goes up in parts, a few at a time, and arrives byte for byte", async () => {
    const size = MULTIPART_FROM_BYTES + 5 * MIB + 1011;
    const file = bigFile("big.mp4", size);
    await storage().upload("library/x.mp4", file, "video/mp4");
    const count = Math.ceil(size / FILE_PART_BYTES);
    expect(calls[0]).toBe("create");
    expect(calls.at(-1)).toBe(`complete ${Array.from({ length: count }, (_, i) => i + 1).join(",")}`); // in order, whatever order they landed in
    expect(calls).not.toContain("put");
    expect([...parts.entries()].sort((a, b) => a[0] - b[0]).map(([, p]) => p.size)).toEqual([...Array(count - 1).fill(FILE_PART_BYTES), size - FILE_PART_BYTES * (count - 1)]);
    expect(completed!.length).toBe(size);
    expect(createHash("sha256").update(completed!).digest("hex")).toBe(await sha256File(file));
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(4);
  });

  it("a hiccup on one part is resent; the upload goes on", async () => {
    failPart.set(2, [500]);
    await storage().upload("library/x.mp4", bigFile("hiccup.mp4", MULTIPART_FROM_BYTES + MIB), "video/mp4");
    expect(calls).toEqual(expect.arrayContaining(["part 2 -> 500", "part 2"]));
    expect(calls).not.toContain("abort");
    expect(completed).not.toBeNull();
  });

  it("a refused part drops the whole upload, after every part in flight has ended", async () => {
    failPart.set(3, [403]);
    await expect(storage().upload("library/x.mp4", bigFile("bad.mp4", MULTIPART_FROM_BYTES + MIB), "video/mp4")).rejects.toMatchObject({ name: "AccessDenied" });
    expect(calls.at(-1)).toBe("abort");
    expect(calls.some((c) => c.startsWith("complete"))).toBe(false);
  });

  it("after a refused part no lane starts another one", async () => {
    const started: number[] = [];
    // The refusal comes at once and the others take a moment, so what starts afterwards doesn't hang on the machine's speed.
    const uploadPart = async (_k: string, _u: string, n: number) => {
      started.push(n);
      if (n === 2) throw new Error("refused");
      await new Promise((r) => setTimeout(r, 200));
      return `e${n}`;
    };
    const s = { createMultipart: async () => "u", uploadPart, completeMultipart: async () => {}, abortMultipart: async () => {} };
    await expect(uploadFileInParts(s, "k", bigFile("lanes.mp4", FILE_PART_BYTES * 8), "video/mp4")).rejects.toThrow("refused");
    expect(started.length).toBeLessThanOrEqual(4);
  });

  it("a small file is still one PUT", async () => {
    await storage().upload("library/s.mp4", bigFile("small.mp4", MIB), "video/mp4");
    expect(calls).toEqual(["put"]);
    expect(putSize).toBe(MIB);
  });

  it("a failing abort doesn't hide the real error", async () => {
    const s = { createMultipart: async () => "u", uploadPart: async () => Promise.reject(new Error("part broke")), completeMultipart: async () => {}, abortMultipart: async () => Promise.reject(new Error("abort broke")) };
    await expect(uploadFileInParts(s, "k", bigFile("abort.mp4", MIB), "video/mp4")).rejects.toThrow("part broke");
  });
});
