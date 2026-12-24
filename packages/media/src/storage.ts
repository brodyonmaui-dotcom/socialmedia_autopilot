// R2 (S3 API) access for the worker's media jobs and the web's sound upload. No ffmpeg / child_process here,
// so the web app may deep-import this file (`@autopilot/media/src/storage.js`). Never logs keys or bodies.
import { createReadStream, createWriteStream, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";

/** The R2 operations the fix, recheck, reel and ingest jobs need. */
export interface MediaStorage {
  download(key: string, toPath: string): Promise<void>;
  upload(key: string, fromPath: string, contentType: string): Promise<void>;
}

/** Plus an in-memory put (the web's sound upload: the file arrives as bytes, never written to disk). */
export interface ByteStorage {
  putBytes(key: string, body: Uint8Array, contentType: string): Promise<void>;
}

/**
 * S3 multipart on R2 (F23 browser upload): the web server creates one multipart upload per file, sends each
 * browser chunk as a part, then completes or aborts it; the worker deletes the raw `incoming/` object after
 * processing. Part numbers are 1-based; every part but the last must be ≥ 5 MiB (S3/R2 rule).
 */
export interface MultipartStorage {
  /** Returns the S3 UploadId. */
  createMultipart(key: string, contentType: string): Promise<string>;
  /** Returns the part's ETag (needed by complete). */
  uploadPart(key: string, uploadId: string, partNumber: number, body: Uint8Array): Promise<string>;
  completeMultipart(key: string, uploadId: string, parts: Array<{ partNumber: number; etag: string }>): Promise<void>;
  /** Drops the uploaded parts. A no-longer-existing upload is not an error. */
  abortMultipart(key: string, uploadId: string): Promise<void>;
  /** Deletes one object. Deleting a missing key is not an error (S3 semantics). */
  deleteObject(key: string): Promise<void>;
}

/** What storage holds, by key, in bytes. */
export interface ListedStorage {
  sizes(): Promise<Map<string, number>>;
}

const isNoSuchUpload = (err: unknown) => {
  const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  return e?.name === "NoSuchUpload" || e?.Code === "NoSuchUpload" || e?.$metadata?.httpStatusCode === 404;
};

/** Files above this go up in parts: one PUT takes at most 5 GiB, and a dropped connection would resend all of it. */
export const MULTIPART_FROM_BYTES = 100 * 1024 ** 2;
/** Part size and parts in flight for a file on disk: 64 MiB of memory at most, up to 156 GiB per file (10,000 parts). */
export const FILE_PART_BYTES = 16 * 1024 ** 2;
export const FILE_PARTS_IN_FLIGHT = 4;

/**
 * A file on disk → one object, in parts read from disk as they are sent (never the whole file in memory). Each part is
 * a buffer, so the SDK can resend it by itself. Any failure drops the parts already sent and throws the first error;
 * the object only exists once every part is in.
 */
export async function uploadFileInParts(
  s: Pick<MultipartStorage, "createMultipart" | "uploadPart" | "completeMultipart" | "abortMultipart">,
  key: string,
  fromPath: string,
  contentType: string,
  opts: { partBytes?: number; inFlight?: number } = {},
): Promise<void> {
  const partBytes = opts.partBytes ?? FILE_PART_BYTES;
  const file = await open(fromPath, "r");
  try {
    const { size } = await file.stat();
    const count = Math.max(1, Math.ceil(size / partBytes));
    const uploadId = await s.createMultipart(key, contentType);
    try {
      const parts: Array<{ partNumber: number; etag: string }> = [];
      let next = 1;
      let failed = false;
      const lane = async () => {
        const buf = Buffer.allocUnsafe(Math.min(partBytes, size));
        while (!failed && next <= count) {
          const n = next++;
          const start = (n - 1) * partBytes;
          const body = buf.subarray(0, Math.min(partBytes, size - start));
          for (let got = 0; got < body.length; ) {
            const { bytesRead } = await file.read(body, got, body.length - got, start + got);
            if (bytesRead === 0) throw new Error("storage: the file got shorter while it was uploaded");
            got += bytesRead;
          }
          parts.push({ partNumber: n, etag: await s.uploadPart(key, uploadId, n, body) });
        }
      };
      const lanes = Array.from({ length: Math.min(opts.inFlight ?? FILE_PARTS_IN_FLIGHT, count) }, () =>
        lane().catch((err: unknown) => {
          failed = true;
          throw err;
        }),
      );
      // Every lane ends before the abort: a part landing after it would stay behind in storage.
      const bad = (await Promise.allSettled(lanes)).find((r) => r.status === "rejected");
      if (bad) throw bad.reason;
      await s.completeMultipart(key, uploadId, parts);
    } catch (err) {
      await s.abortMultipart(key, uploadId).catch(() => {}); // storage drops unfinished uploads by itself after 7 days
      throw err;
    }
  } finally {
    await file.close();
  }
}

/** A transfer in which no byte moves for this long is given up. An idle limit, never a total one: a file can be many GB. */
export const STORAGE_IDLE_MS = 60_000;

export class StorageStalledError extends Error {
  constructor(idleMs: number) {
    super(`storage: no bytes for ${idleMs / 1000} s`);
    this.name = "StorageStalledError";
  }
}

/** Runs a call that carries a file's bytes; it says `moved` as they go, and is aborted once that stays out for `idleMs`. */
async function whileMoving<T>(idleMs: number, run: (signal: AbortSignal, moved: () => void) => Promise<T>): Promise<T> {
  const stop = new AbortController();
  const idle = setTimeout(() => stop.abort(new StorageStalledError(idleMs)), idleMs);
  try {
    return await run(stop.signal, () => void idle.refresh());
  } catch (err) {
    throw stop.signal.aborted ? stop.signal.reason : err;
  } finally {
    clearTimeout(idle);
  }
}

/** Passes the bytes on and says so. */
const meter = (moved: () => void) =>
  new Transform({
    transform(chunk, _enc, cb) {
      moved();
      cb(null, chunk);
    },
  });

function* slices(b: Uint8Array): Generator<Uint8Array> {
  for (let at = 0; at < b.length; at += 64 * 1024) yield b.subarray(at, at + 64 * 1024);
}

const NETWORK_CODES = new Set(["ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "ETIMEDOUT", "EPIPE", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "ENETDOWN", "EHOSTUNREACH", "ERR_STREAM_PREMATURE_CLOSE"]);

/** True for what may well work the next time: a stalled or dropped connection, a time-out, "slow down", a 5xx. Never a missing object or a refusal. */
export function isTransientStorageError(err: unknown): boolean {
  const e = err as { name?: string; code?: unknown; $metadata?: { httpStatusCode?: number }; $response?: { statusCode?: number } } | null | undefined;
  const status = e?.$metadata?.httpStatusCode ?? e?.$response?.statusCode ?? 0;
  return e?.name === "StorageStalledError" || e?.name === "TimeoutError" || NETWORK_CODES.has(String(e?.code)) || status >= 500 || status === 429 || status === 408;
}

/** Same env names as the laptop ingest agent (tools/ingest-agent). Null when any is missing. */
export function r2StorageFromEnv(env: NodeJS.ProcessEnv): (MediaStorage & ByteStorage & MultipartStorage & ListedStorage) | null {
  const accountId = env.R2_ACCOUNT_ID?.trim();
  const accessKeyId = env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY?.trim();
  const bucket = env.R2_BUCKET_MEDIA?.trim();
  if (!accountId || !accessKeyId || !secretAccessKey || !bucket) return null;
  const client = new S3Client({ region: "auto", endpoint: `https://${accountId}.r2.cloudflarestorage.com`, credentials: { accessKeyId, secretAccessKey } });
  return s3Storage(client, bucket);
}

/** The storage calls on one bucket (split from the env so tests can point the real client at a local stub). */
export function s3Storage(client: S3Client, bucket: string, idleMs = STORAGE_IDLE_MS): MediaStorage & ByteStorage & MultipartStorage & ListedStorage {
  /**
   * An upload call that may not stall. Each attempt's body goes out in small pieces, so it shows when they stop (the
   * SDK's own socketTimeout doesn't see a big buffer move over TLS). A buffer stays the SDK's to resend.
   */
  const send = (c: PutObjectCommand | UploadPartCommand) =>
    whileMoving(idleMs, async (signal, moved) => {
      const cmd = c as UploadPartCommand; // the two only differ in types here
      let body: Transform | undefined;
      cmd.middlewareStack.add(
        (next) => async (args) => {
          const r = args.request as { body?: unknown };
          const from = r.body instanceof Uint8Array ? Readable.from(slices(r.body), { objectMode: false }) : (r.body as Readable);
          moved(); // a new attempt
          body = meter(moved);
          pipeline(from, body).catch(() => {}); // the call itself ends with the reason
          return next({ ...args, request: Object.assign(Object.create(Object.getPrototypeOf(r)), r, { body }) });
        },
        { step: "deserialize", priority: "low", name: "movingBody" },
      );
      try {
        return await client.send(cmd, { abortSignal: signal });
      } finally {
        body?.destroy();
      }
    });
  const s: MediaStorage & ByteStorage & MultipartStorage & ListedStorage = {
    async sizes() {
      const out = new Map<string, number>();
      let from: string | undefined;
      do {
        const r = await client.send(new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: from }));
        for (const o of r.Contents ?? []) if (o.Key) out.set(o.Key, Number(o.Size ?? 0));
        from = r.IsTruncated ? r.NextContinuationToken : undefined;
      } while (from);
      return out;
    },
    async download(key, toPath) {
      await whileMoving(idleMs, async (signal, moved) => {
        const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: signal });
        if (!res.Body) throw new Error("storage: empty object");
        await pipeline(res.Body as Readable, meter(moved), createWriteStream(toPath), { signal });
      });
    },
    async upload(key, fromPath, contentType) {
      const { size } = statSync(fromPath);
      if (size > MULTIPART_FROM_BYTES) return uploadFileInParts(s, key, fromPath, contentType);
      await send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: createReadStream(fromPath), ContentLength: size, ContentType: contentType }));
    },
    async putBytes(key, body, contentType) {
      await send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentLength: body.byteLength, ContentType: contentType }));
    },
    async createMultipart(key, contentType) {
      const res = await client.send(new CreateMultipartUploadCommand({ Bucket: bucket, Key: key, ContentType: contentType }));
      if (!res.UploadId) throw new Error("storage: no upload id");
      return res.UploadId;
    },
    async uploadPart(key, uploadId, partNumber, body) {
      const res = await send(new UploadPartCommand({ Bucket: bucket, Key: key, UploadId: uploadId, PartNumber: partNumber, Body: body, ContentLength: body.byteLength }));
      if (!res.ETag) throw new Error("storage: no part etag");
      return res.ETag;
    },
    async completeMultipart(key, uploadId, parts) {
      await client.send(
        new CompleteMultipartUploadCommand({
          Bucket: bucket,
          Key: key,
          UploadId: uploadId,
          MultipartUpload: { Parts: [...parts].sort((a, b) => a.partNumber - b.partNumber).map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })) },
        }),
      );
    },
    async abortMultipart(key, uploadId) {
      try {
        await client.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }));
      } catch (err) {
        if (!isNoSuchUpload(err)) throw err;
      }
    },
    async deleteObject(key) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    },
  };
  return s;
}
