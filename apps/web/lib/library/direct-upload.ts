/**
 * Sends one file's parts (ROADMAP-auto-edit S1.3, browser side, no DOM): straight to R2 with presigned URLs, a few at a
 * time, signs ahead in small batches and re-signs before a URL expires, goes on from what R2 already holds (ListParts via
 * the server) after the screen locked, and completes. The way through our own server uses the same rules with its own
 * part addresses. Network, signing and timers are injected, so the rules are unit-tested (__tests__/direct-upload.test.ts).
 *
 * Every part is read into memory before it's sent. Since iOS 26.5 Safari can send a picked file, or a slice of one, as an
 * empty body (WebKit bug 319985), and a copy in the browser's own disk space can fail to open for a moment.
 *
 * Falling back: when R2 refuses the browser (no CORS rule yet), it throws DirectRefused and the caller restarts that file
 * through the server route (8 MiB parts). The browser reports a refusal, a weak signal and an expired URL (a 403 without
 * CORS headers) all as the same network error, so it's re-signed and retried first, and only counts as refused when R2
 * can be reached and yet not one byte of any direct part got out in this page session. Otherwise it's the connection.
 */
import { backoffMs, PART_RETRIES, splitParts, type Part } from "./upload-queue.js";

export const PARTS_IN_FLIGHT = 4;
/** The same, through our own server. */
export const PARTS_THROUGH_SERVER = 2;
/** URLs signed per request (the server allows up to 32). */
export const SIGN_AHEAD = 8;
/** A URL with less than this left is signed again before use. */
export const RESIGN_MARGIN_MS = 2 * 60_000;

/** A part that hasn't moved for this long has a dead connection: it's sent again on a new one. */
export const STALL_MS = 45_000;
/** The same, just after the phone slept: what died meanwhile doesn't always say so. */
export const STALL_AFTER_SLEEP_MS = 12_000;
/** Longest wait for our own server's answer about a part; finishing a big file takes storage longer. */
const ASK_MS = 30_000;
const COMPLETE_MS = 90_000;

/** Tells a dead connection from a slow one. `moved` on every sign of life, `stalled` on every tick. */
export function stallWatch(now: number): { moved(now: number): void; stalled(now: number): boolean } {
  let last = now;
  let looked = now;
  return {
    moved: (t) => void (last = t),
    stalled: (t) => {
      if (t - looked > 5000) last = Math.max(last, t - (STALL_MS - STALL_AFTER_SLEEP_MS)); // the page itself was asleep
      looked = t;
      return t - last >= STALL_MS;
    },
  };
}

/** Why a PUT failed: no HTTP answer the page can read (network / CORS / expired), or an HTTP status. */
export class PutError extends Error {
  constructor(
    readonly kind: "network" | "http",
    readonly status = 0,
  ) {
    super(kind === "network" ? "network" : `part ${status}`);
    this.name = "PutError";
  }
}

/** R2 refused the browser before any direct part went through: restart this file through the server. */
export class DirectRefused extends Error {
  constructor() {
    super("direct upload refused");
    this.name = "DirectRefused";
  }
}

/** Pause / cancel / leaving the page. */
export class UploadStopped extends Error {
  constructor() {
    super("stopped");
    this.name = "UploadStopped";
  }
}

/** The sign-in ended: nothing is lost, it goes on after signing in again. */
export class SignedOut extends Error {
  constructor() {
    super("signed out");
    this.name = "SignedOut";
  }
}

/** The phone no longer hands over the picked video (it clears its temporary copies away). Picked again, it goes on. */
export class FileGone extends Error {
  constructor() {
    super("the file can't be read any more");
    this.name = "FileGone";
  }
}

/** The server answered a non-2xx with this message (e.g. "Parts missing: 2."). */
export class ServerError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ServerError";
  }
}

export interface DirectDeps<B> {
  /** POST /app/media/upload/<id>/sign. Throws ServerError on a refusal. */
  sign(uploadId: string, parts: number[]): Promise<{ urls: Array<{ n: number; url: string }>; ttlS: number }>;
  /** GET /app/media/upload/<id>/parts. */
  listParts(uploadId: string): Promise<{ partSize: number; parts: Array<{ n: number; size: number }> }>;
  /** PUT the bytes to the presigned URL (no extra headers). Throws PutError. */
  put(url: string, body: B, onProgress: (loaded: number) => void): Promise<void>;
  /** Does storage answer at all? Never throws. */
  reachable(url: string): Promise<boolean>;
  /** POST /app/media/upload/<id>/complete → the upload's status. Throws ServerError on a refusal. */
  complete(uploadId: string): Promise<string>;
  /** These bytes of the file, in memory. Throws FileGone when they can't be had. */
  read(start: number, end: number): Promise<B>;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** True once the creator paused or cancelled, or the page is going away. */
  shouldStop(): boolean;
}

export interface DirectSession {
  /** Has storage taken any bytes from this page session? (Shared across files.) */
  succeeded: boolean;
}

export interface SendOptions {
  uploadId: string;
  size: number;
  partSize: number;
  /** Ask R2 what it already holds first (resume after the screen locked or a pause). */
  resume?: boolean;
  session: DirectSession;
  /** 0..1, finished bytes plus in-flight progress. */
  onProgress?: (fraction: number) => void;
  /** Parts in flight. */
  lanes?: number;
}

/** Sends every missing part, then completes. Resolves with the server status ("uploaded", or later). */
export async function sendDirect<B>(d: DirectDeps<B>, o: SendOptions): Promise<string> {
  const parts = splitParts(o.size, o.partSize);
  const done = new Set<number>();
  const loaded = new Map<number, number>();
  const report = () => {
    if (!o.onProgress || o.size <= 0) return;
    let bytes = 0;
    for (const p of parts) bytes += done.has(p.n) ? p.end - p.start : (loaded.get(p.n) ?? 0);
    o.onProgress(Math.max(0, Math.min(1, bytes / o.size)));
  };
  const expected = (p: Part) => p.end - p.start;
  const markHeld = async () => {
    const held = await d.listParts(o.uploadId);
    if (held.parts.length > 0) o.session.succeeded = true; // R2 has taken parts of it: from here on it's the connection
    done.clear();
    for (const h of held.parts) {
      const p = parts[h.n - 1];
      if (p && h.size === expected(p)) done.add(p.n); // a short or oversized part is sent again
    }
  };
  if (o.resume) {
    try {
      await markHeld();
    } catch (err) {
      // "It takes no more parts": it may have been finished already, with the answer lost on the way (a locked screen).
      // Completing again says so; it never closes a finished one.
      if (err instanceof ServerError && err.status === 409) return d.complete(o.uploadId);
      throw err;
    }
  }
  report();

  // `useUntil` = when to stop using a URL: its expiry minus the margin (at most half its life, for short-lived URLs).
  const urls = new Map<number, { url: string; useUntil: number }>();
  let signing: Promise<void> | null = null;
  const fresh = (n: number) => {
    const u = urls.get(n);
    return u && u.useUntil > d.now() ? u.url : null;
  };
  const urlFor = async (n: number, todo: readonly Part[]): Promise<string> => {
    for (;;) {
      const have = fresh(n);
      if (have) return have;
      if (signing) {
        await signing;
        continue;
      }
      const want = [n, ...todo.map((p) => p.n).filter((m) => m !== n && !done.has(m) && !fresh(m))].slice(0, SIGN_AHEAD);
      signing = (async () => {
        const r = await d.sign(o.uploadId, want);
        const lifeMs = Math.max(0, r.ttlS * 1000);
        const useUntil = d.now() + lifeMs - Math.min(RESIGN_MARGIN_MS, lifeMs / 2);
        for (const u of r.urls) urls.set(u.n, { url: u.url, useUntil });
        if (!r.urls.some((u) => u.n === n)) throw new ServerError(502, "The server didn't sign that part.");
      })().finally(() => {
        signing = null;
      });
      await signing;
      // Just signed: use it even if the clock says it's already inside the margin (a very short TTL).
      const got = urls.get(n);
      if (got) return got.url;
    }
  };

  const sendParts = async (todo: Part[]) => {
    let next = 0;
    let failure: unknown = null;
    const lane = async () => {
      while (failure == null) {
        const p = todo[next++];
        if (!p) return;
        for (let attempt = 0; ; attempt++) {
          if (d.shouldStop()) throw new UploadStopped();
          let url = "";
          try {
            const body = await d.read(p.start, p.end);
            url = await urlFor(p.n, todo);
            if (d.shouldStop()) throw new UploadStopped();
            await d.put(url, body, (b) => {
              if (b > 0) o.session.succeeded = true; // the browser only sends bytes once storage has allowed it
              loaded.set(p.n, b);
              report();
            });
            done.add(p.n);
            loaded.delete(p.n);
            o.session.succeeded = true;
            report();
            break;
          } catch (err) {
            loaded.delete(p.n);
            if (err instanceof UploadStopped || d.shouldStop()) throw new UploadStopped();
            if (!(err instanceof PutError)) throw err; // a signing refusal: the server's words reach the page
            urls.delete(p.n); // possibly expired: sign again
            if (attempt >= PART_RETRIES) throw err.kind === "network" && !o.session.succeeded && (await d.reachable(url)) ? new DirectRefused() : err;
            await d.sleep(backoffMs(attempt + 1));
          }
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.max(1, Math.min(o.lanes ?? PARTS_IN_FLIGHT, todo.length)) }, () =>
        lane().catch((err) => {
          failure ??= err;
        }),
      ),
    );
    if (failure != null) throw failure;
  };

  await sendParts(parts.filter((p) => !done.has(p.n)));
  try {
    return await d.complete(o.uploadId);
  } catch (err) {
    // R2 is the truth: if it says a part is missing or wrong, send those again once and complete again.
    if (!(err instanceof ServerError) || err.status !== 400) throw err;
    await markHeld();
    const missing = parts.filter((p) => !done.has(p.n));
    if (missing.length === 0) throw err;
    await sendParts(missing);
    return d.complete(o.uploadId);
  }
}

/** The browser's PUT with upload progress (XMLHttpRequest; fetch has none). No headers, so only the CORS preflight. */
export function xhrPut(url: string, body: ArrayBuffer, onProgress: (loaded: number) => void, track?: Set<XMLHttpRequest>): Promise<void> {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    const watch = stallWatch(Date.now());
    let dead = false;
    const timer = setInterval(() => {
      if (!watch.stalled(Date.now())) return;
      dead = true;
      x.abort();
    }, 1000);
    const over = () => {
      clearInterval(timer);
      track?.delete(x);
    };
    track?.add(x);
    x.open("PUT", url);
    x.upload.onprogress = (e) => {
      watch.moved(Date.now());
      onProgress(e.loaded);
    };
    x.onload = () => {
      over();
      if (x.status >= 200 && x.status < 300) resolve();
      else reject(new PutError("http", x.status));
    };
    x.onerror = () => {
      over();
      reject(new PutError("network"));
    };
    x.onabort = () => {
      over();
      reject(dead ? new PutError("network") : new UploadStopped());
    };
    x.send(body);
  });
}

/** Asks our own server, with a time limit. Throws SignedOut, or ServerError with the server's plain words. */
export async function askServer<T>(path: string, o: { post?: unknown; ms?: number } = {}): Promise<T> {
  const res = await fetch(`/app/media/upload/${path}`, {
    cache: "no-store",
    redirect: "manual", // no session: the server sends the browser to the login page
    signal: AbortSignal.timeout(o.ms ?? ASK_MS),
    ...(o.post === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(o.post) }),
  });
  if (res.type === "opaqueredirect" || res.status === 401) throw new SignedOut();
  const body = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok || body === null) throw new ServerError(res.ok ? 502 : res.status, body?.error ?? "The app didn't answer properly.");
  return body;
}

/** Tries to read a part again after this long: a phone short of memory, or a disk that was busy. */
const READ_AGAIN_MS = [200, 1000, 3000];

export async function readBytes(file: Blob, start: number, end: number, sleep: (ms: number) => Promise<void>): Promise<ArrayBuffer> {
  for (let i = 0; ; i++) {
    const bytes = await file.slice(start, end).arrayBuffer().catch(() => null);
    if (bytes?.byteLength === end - start) return bytes;
    const wait = READ_AGAIN_MS[i];
    if (wait === undefined) throw new FileGone();
    await sleep(wait);
  }
}

/** The real deps for one file in the browser. `server` = its parts go through our own server instead of straight to storage. */
export function browserDirectDeps(file: Blob, o: { shouldStop: () => boolean; track?: Set<XMLHttpRequest>; server?: boolean }): DirectDeps<ArrayBuffer> {
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  return {
    sign: async (id, parts) =>
      o.server ? { urls: parts.map((n) => ({ n, url: `/app/media/upload/${id}/part/${n}` })), ttlS: 24 * 3600 } : askServer(`${id}/sign`, { post: { parts } }),
    listParts: (id) => askServer(`${id}/parts`),
    put: (url, body, onProgress) => xhrPut(url, body, onProgress, o.track),
    // no-cors: any answer counts, even a refusal the page can't read.
    reachable: async (url) =>
      !o.server &&
      fetch(url, { mode: "no-cors", cache: "no-store", signal: AbortSignal.timeout(ASK_MS) }).then(
        () => true,
        () => false,
      ),
    complete: async (id) => (await askServer<{ status: string }>(`${id}/complete`, { post: {}, ms: COMPLETE_MS })).status,
    read: (start, end) => readBytes(file, start, end, sleep),
    now: () => Date.now(),
    sleep,
    shouldStop: o.shouldStop,
  };
}
