/** The page's side of making a video smaller: starts the worker, watches it, and hands back the smaller file, or null = send the original. */
import type { MediaRole } from "@autopilot/core";
import { parseSmall, shrunkIsWhole, SMALL_KEY, smallFor, withSmall, worthGoingOn, type ShrinkPlan, type SmallCopy, type VideoFacts } from "./plan.js";
import type { ShrinkAsk, ShrinkSays } from "./worker.js";

const PREFIX = "small-";
/** A copy nobody came back for. */
const OLD_MS = 2 * 24 * 3600_000;
/** No sign of the converter for this long while the page is in view: it's stuck (a locked screen can take the video chip away). */
const SILENT_MS = 25_000;

const small = (): SmallCopy[] => {
  try {
    return parseSmall(window.localStorage.getItem(SMALL_KEY));
  } catch {
    return [];
  }
};
/** The size this device sent for that video before, when it sent a smaller copy. */
export const sentSize = (f: { name: string; size: number }): number => smallFor(small(), f)?.size ?? f.size;

const fileName = (f: { name: string; size: number }): string => `${PREFIX}${f.size}-${encodeURIComponent(f.name).slice(-80)}.mp4`;
const root = async (): Promise<FileSystemDirectoryHandle | null> => {
  try {
    return typeof VideoEncoder === "undefined" || typeof VideoDecoder === "undefined" || typeof Worker === "undefined" ? null : await navigator.storage.getDirectory();
  } catch {
    return null; // a private window: no disk space of its own
  }
};
const asFile = async (dir: FileSystemDirectoryHandle, name: string): Promise<File | null> => dir.getFileHandle(name).then((h) => h.getFile(), () => null);

/** Once it's in storage, the phone's copy goes. */
export async function dropSmall(f: { name: string; size: number }): Promise<void> {
  await (await root())?.removeEntry(fileName(f)).catch(() => {});
}

/** Copies left behind by a page that never came back. */
export async function clearOldSmall(now: number = Date.now()): Promise<void> {
  const dir = await root();
  if (!dir) return;
  const names: string[] = [];
  for await (const name of (dir as unknown as { keys(): AsyncIterable<string> }).keys()) if (name.startsWith(PREFIX)) names.push(name);
  for (const name of names) {
    const f = await asFile(dir, name);
    if (f && now - f.lastModified > OLD_MS) await dir.removeEntry(name).catch(() => {});
  }
}

export interface ShrinkOptions {
  role: MediaRole;
  signal: AbortSignal;
  onProgress: (fraction: number) => void;
  /** Measured on this page, bytes a second; null = not yet. */
  uploadBps: () => number | null;
}
export interface Shrunk {
  file: File;
  /** The very copy an earlier visit made: an upload that broke off can go on with it. */
  again: boolean;
}

type Outcome = "ok" | "no" | "broke";

const oneTry = (file: File, to: string, o: ShrinkOptions): Promise<Outcome> =>
  new Promise((resolve) => {
    const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    let plan: ShrinkPlan | null = null;
    let facts: VideoFacts | null = null;
    let startedAt = 0;
    let heard = Date.now();
    let looked = Date.now();
    const end = (r: Outcome) => {
      clearInterval(watch);
      o.signal.removeEventListener("abort", stop);
      worker.terminate();
      resolve(r);
    };
    const stop = () => end("no");
    const watch = setInterval(() => {
      const now = Date.now();
      // The page itself was asleep: the converter gets its time again.
      if (now - looked > 5000 || document.visibilityState !== "visible") heard = now;
      looked = now;
      if (now - heard > SILENT_MS) end("broke");
    }, 1000);
    o.signal.addEventListener("abort", stop);
    worker.onerror = () => end("broke");
    worker.onmessage = (e: MessageEvent<ShrinkSays>) => {
      const m = e.data;
      heard = Date.now();
      if (m.kind === "plan") {
        ({ plan, facts } = m);
        startedAt = heard;
        if (!plan.go) end("no");
      } else if (m.kind === "progress") {
        o.onProgress(m.progress);
        if (plan?.go && !worthGoingOn({ elapsedMs: heard - startedAt, progress: m.progress, size: file.size, estBytes: plan.estBytes, uploadBps: o.uploadBps() })) end("no");
      } else if (m.kind === "done") end(plan?.go && facts && shrunkIsWhole(facts, m.after, plan) ? "ok" : "no");
      else end("broke");
    };
    if (o.signal.aborted) return end("no");
    worker.postMessage({ file, role: o.role, to } satisfies ShrinkAsk);
  });

/** null = send the original: it's small enough, this phone can't, it would take longer than it saves, or it was cancelled. */
export async function shrinkFile(file: File, o: ShrinkOptions): Promise<Shrunk | null> {
  const dir = await root();
  if (!dir) return null;
  const name = fileName(file);
  const known = smallFor(small(), file);
  if (known) {
    const kept = await asFile(dir, name);
    if (kept && kept.size === known.size) return { file: kept, again: true };
  }
  try {
    let r = await oneTry(file, name, o);
    if (r === "broke" && !o.signal.aborted) {
      // The screen locked under it: once more, after the first try let go of its file.
      await new Promise((done) => setTimeout(done, 500));
      r = await oneTry(file, name, o);
    }
    const copy = r === "ok" ? await asFile(dir, name) : null;
    if (copy) {
      try {
        window.localStorage.setItem(SMALL_KEY, JSON.stringify(withSmall(small(), { name: file.name, from: file.size, size: copy.size, at: Date.now() })));
      } catch {
        /* storage blocked: it's only not recognised the next time */
      }
      return { file: copy, again: false };
    }
  } catch {
    /* the original goes instead */
  }
  await dir.removeEntry(name).catch(() => {});
  return null;
}
