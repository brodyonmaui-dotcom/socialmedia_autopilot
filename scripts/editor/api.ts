// Talks to /app/api/editor from a cloud session. Everything goes through curl, which already knows the session's
// proxy and certificates. The token is normally never here: the session's network adds it (a saved network secret);
// EDITOR_API_TOKEN is only for a local test. Never prints links, headers or tokens.
import { spawn } from "node:child_process";
import { closeSync, openSync, readSync, statSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function apiBase(env: Record<string, string | undefined> = process.env): string {
  const raw = env.EDITOR_API_BASE?.trim().replace(/\/+$/, "");
  if (!raw) throw new Error("EDITOR_API_BASE isn't set (the app's address, like https://app.example.com). See docs/runbooks/cloud-editor.md.");
  if (!/^https:\/\//.test(raw) && !/^http:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(raw)) throw new Error("EDITOR_API_BASE must start with https://");
  return `${raw}/app/api/editor`;
}

/** curl with its options on stdin (so no link or token shows up in the process list). */
export function curl(options: string[], args: string[] = []): Promise<{ code: number; out: string }> {
  return new Promise((resolve, reject) => {
    const p = spawn("curl", ["-sS", "--config", "-", ...args], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (b) => (out += b));
    p.stderr.resume();
    p.on("error", reject);
    p.on("close", (code) => resolve({ code: code ?? 1, out }));
    p.stdin.end(options.join("\n") + "\n");
  });
}
const q = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

export interface ApiResult<T> {
  status: number;
  body: T;
}
export async function api<T = any>(method: "GET" | "POST", path: string, body?: unknown): Promise<ApiResult<T>> {
  const tmp = mkdtempSync(join(tmpdir(), "editor-api-"));
  try {
    const opts = [`url = ${q(apiBase() + path)}`, `request = ${method}`, `max-time = 60`, `write-out = "\\n%{http_code}"`];
    const token = process.env.EDITOR_API_TOKEN?.trim();
    if (token) opts.push(`header = ${q(`Authorization: Bearer ${token}`)}`);
    if (method === "POST") {
      const f = join(tmp, "body.json");
      writeFileSync(f, JSON.stringify(body ?? {}));
      opts.push(`header = "Content-Type: application/json"`, `data-binary = ${q(`@${f}`)}`);
    }
    const r = await curl(opts);
    const cut = r.out.lastIndexOf("\n");
    const status = Number(r.out.slice(cut + 1));
    if (r.code !== 0 || !status) throw new Error(`The app didn't answer (curl ${r.code}). Is it up, and is its address allowed by this environment's network?`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(r.out.slice(0, cut) || "null");
    } catch {
      throw new Error(`The app answered ${status} with something that isn't JSON${status === 401 ? " (basic auth in front? The Caddy rule for /app/api/editor isn't live yet)" : ""}.`);
    }
    if (status === 401) throw new Error("The app refused the token. Save it again as a network secret for the app's host (docs/runbooks/cloud-editor.md).");
    return { status, body: parsed as T };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
export async function get<T = any>(path: string): Promise<T> {
  const r = await api<any>("GET", path);
  if (r.status !== 200) throw new Error(r.body?.error ?? `The app answered ${r.status}.`);
  return r.body as T;
}

/** Sends a whole file as the request's body (a sound: up to 60 MB). */
export async function postFile<T = any>(path: string, file: string): Promise<ApiResult<T>> {
  const token = process.env.EDITOR_API_TOKEN?.trim();
  const r = await curl([
    `url = ${q(apiBase() + path)}`,
    "request = POST",
    "max-time = 300",
    `write-out = "\\n%{http_code}"`,
    `header = "Content-Type: application/octet-stream"`,
    ...(token ? [`header = ${q(`Authorization: Bearer ${token}`)}`] : []),
    `data-binary = ${q(`@${file}`)}`,
  ]);
  const cut = r.out.lastIndexOf("\n");
  const status = Number(r.out.slice(cut + 1));
  if (r.code !== 0 || !status) throw new Error(`The app didn't answer (curl ${r.code}).`);
  try {
    return { status, body: JSON.parse(r.out.slice(0, cut) || "null") as T };
  } catch {
    throw new Error(`The app answered ${status}. Is this version of the app on the server yet?`);
  }
}

export async function download(url: string, to: string): Promise<void> {
  const r = await curl([`url = ${q(url)}`, `output = ${q(to)}`, "fail", "location", "retry = 3", "max-time = 1200"]);
  if (r.code !== 0) throw new Error(`Download failed (curl ${r.code}).`);
}

/** Sends one byte range of a file to a presigned link. */
export async function putPart(url: string, file: string, offset: number, size: number): Promise<void> {
  const tmp = mkdtempSync(join(tmpdir(), "editor-part-"));
  try {
    const part = join(tmp, "part");
    const buf = Buffer.alloc(size);
    const fd = openSync(file, "r");
    try {
      let got = 0;
      while (got < size) {
        const n = readSync(fd, buf, got, size - got, offset + got);
        if (!n) throw new Error("The video file ended early.");
        got += n;
      }
    } finally {
      closeSync(fd);
    }
    writeFileSync(part, buf);
    const r = await curl([`url = ${q(url)}`, `upload-file = ${q(part)}`, "fail", "retry = 3", "max-time = 900"]);
    if (r.code !== 0) throw new Error(`Upload failed (curl ${r.code}).`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** The byte ranges of a file cut into parts (1-based numbers). */
export function partRanges(size: number, partSize: number): Array<{ n: number; offset: number; size: number }> {
  const out: Array<{ n: number; offset: number; size: number }> = [];
  for (let offset = 0, n = 1; offset < size; offset += partSize, n++) out.push({ n, offset, size: Math.min(partSize, size - offset) });
  return out;
}

export async function uploadEdit(id: string, file: string, partSize: number): Promise<void> {
  const parts = partRanges(statSync(file).size, partSize);
  for (let i = 0; i < parts.length; i += 4) {
    const batch = parts.slice(i, i + 4);
    const signed = await api<{ urls?: Array<{ n: number; url: string }>; error?: string }>("POST", `/edits/${id}/sign`, { parts: batch.map((p) => p.n) });
    if (!signed.body.urls) throw new Error(signed.body.error ?? "No upload links.");
    const byN = new Map(signed.body.urls.map((u) => [u.n, u.url]));
    await Promise.all(batch.map((p) => putPart(byN.get(p.n)!, file, p.offset, p.size)));
  }
  const done = await api<{ error?: string }>("POST", `/edits/${id}/complete`);
  if (done.status !== 200) throw new Error(done.body?.error ?? "The upload couldn't be completed.");
}
