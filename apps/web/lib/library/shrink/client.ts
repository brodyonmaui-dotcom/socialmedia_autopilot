/** The page's side of making a video smaller: starts the worker, watches it, and hands back the smaller file, or none = send the original. */
import type { MediaRole, VideoType } from "@autopilot/core";
import { AT_WORK_KEY, looksRight, NOT_AT_WORK, parseAtWork, parseSmall, SHUT_DOWN, shrunkIsWhole, shutDowns, SMALL_KEY, smallFor, tooRisky, withSmall, worthGoingOn, type AtWork, type CopyFacts, type Look, type ShrinkPlan, type SmallCopy, type VideoFacts } from "./plan.js";
import type { ShrinkAsk, ShrinkSays } from "./worker.js";

const PREFIX = "small-";
/** A copy nobody came back for. */
const OLD_MS = 2 * 24 * 3600_000;
/** No sign of the converter for this long while the page is in view: it's stuck (a locked screen can take the video chip away). */
const SILENT_MS = 25_000;
/** A try the phone slept through doesn't count, up to this many. */
const MAX_TRIES = 6;
/** The longest copy kept in memory, where the browser has no disk space of its own. */
const MEMORY_MAX = 400_000_000;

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
/** The browser's private disk space; null in a private window. */
const root = async (): Promise<FileSystemDirectoryHandle | null> => {
  try {
    return await navigator.storage.getDirectory();
  } catch {
    return null;
  }
};
const readWork = (): AtWork => {
  try {
    return parseAtWork(window.localStorage.getItem(AT_WORK_KEY));
  } catch {
    return NOT_AT_WORK;
  }
};
const writeWork = (w: AtWork): void => {
  try {
    window.localStorage.setItem(AT_WORK_KEY, JSON.stringify(w));
  } catch {
    /* storage blocked: no guard */
  }
};
/** While a video is made smaller: a sign of life every other second, taken back when the page is left or put away. */
function atWork(): { beat(): void; end(made: boolean): void } {
  let on = true;
  let last = 0;
  const beat = () => {
    if (!on || document.visibilityState !== "visible" || Date.now() - last < 2000) return;
    last = Date.now();
    writeWork({ ...readWork(), at: last });
  };
  const away = () => {
    last = 0;
    writeWork({ ...readWork(), at: 0 });
  };
  const seen = () => (document.visibilityState === "visible" ? beat() : away());
  document.addEventListener("visibilitychange", seen);
  window.addEventListener("pagehide", away);
  return {
    beat,
    end: (made) => {
      on = false;
      document.removeEventListener("visibilitychange", seen);
      window.removeEventListener("pagehide", away);
      writeWork(made ? NOT_AT_WORK : { ...readWork(), at: 0 });
    },
  };
}
/** Did the phone shut the page down on this work before? Counted when the next video's turn comes. */
function risky(): boolean {
  const w = shutDowns(readWork(), Date.now());
  writeWork(w);
  return tooRisky(w, Date.now());
}
const canShrink = () => typeof VideoEncoder !== "undefined" && typeof VideoDecoder !== "undefined" && typeof Worker !== "undefined" && typeof OffscreenCanvas !== "undefined";
const asFile = async (dir: FileSystemDirectoryHandle, name: string): Promise<File | null> => dir.getFileHandle(name).then((h) => h.getFile(), () => null);

/** The finished copy of a video sent before, when it's still on this device. */
export async function keptSmall(f: { name: string; size: number }): Promise<File | null> {
  const known = smallFor(small(), f);
  const dir = known && (await root());
  const kept = dir ? await asFile(dir, fileName(f)) : null;
  return kept && kept.size === known!.size ? kept : null;
}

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
  videoType: VideoType | null;
  signal: AbortSignal;
  onProgress: (fraction: number) => void;
  /** Measured on this page, bytes a second; null = not yet. */
  uploadBps: () => number | null;
}
export interface Shrunk {
  /** null = send the original: it's small enough, this phone can't, it would take longer than it saves, or it was cancelled. */
  copy: Blob | null;
  /** The very copy an earlier visit made: an upload that broke off can go on with it. */
  again: boolean;
  /** What happened, for the upload diary. */
  said: ShrinkStory;
}
export interface ShrinkStory {
  why: string;
  tries: number;
  /** Seconds it took. */
  s: number;
  facts?: VideoFacts;
  plan?: ShrinkPlan;
  after?: CopyFacts;
  look?: Look;
  codec?: string;
}

interface Try extends Pick<ShrinkStory, "facts" | "plan" | "after" | "look" | "codec"> {
  /** "ok" = the copy is good, "no" = the original goes, "broke" = worth another try. */
  end: "ok" | "no" | "broke";
  why: string;
  /** The page was out of sight at some point. */
  slept: boolean;
  /** The copy itself, when it isn't on disk. */
  copy?: Blob | null;
}

const oneTry = (file: File, to: string, onDisk: boolean, o: ShrinkOptions, beat: () => void): Promise<Try> =>
  new Promise((resolve) => {
    const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" });
    const t: Pick<Try, "facts" | "plan" | "after" | "look" | "codec" | "copy"> = {};
    let startedAt = 0;
    let heard = Date.now();
    let looked = Date.now();
    let slept = false;
    const end = (how: Try["end"], why: string) => {
      clearInterval(watch);
      o.signal.removeEventListener("abort", stop);
      worker.terminate();
      resolve({ ...t, end: how, why, slept });
    };
    const stop = () => end("no", "stopped");
    const watch = setInterval(() => {
      const now = Date.now();
      // The page itself was asleep: the converter gets its time again.
      if (now - looked > 5000 || document.visibilityState !== "visible") {
        heard = now;
        slept = true;
      }
      looked = now;
      if (now - heard > SILENT_MS) end("broke", "silent");
    }, 1000);
    o.signal.addEventListener("abort", stop);
    worker.onerror = (e) => end("broke", `worker: ${String(e.message ?? "").slice(0, 120)}`);
    worker.onmessage = (e: MessageEvent<ShrinkSays>) => {
      const m = e.data;
      heard = Date.now();
      beat();
      const { plan, facts } = t;
      if (m.kind === "plan") {
        t.plan = m.plan;
        if (m.facts) t.facts = m.facts;
        startedAt = heard;
        if (!m.plan.go) end("no", m.plan.why);
        else if (!onDisk && m.plan.estBytes > MEMORY_MAX) end("no", "no disk space of its own");
      } else if (m.kind === "progress") {
        o.onProgress(m.progress);
        if (plan?.go && !worthGoingOn({ elapsedMs: heard - startedAt, progress: m.progress, size: file.size, estBytes: plan.estBytes, uploadBps: o.uploadBps() })) end("no", "slower than sending it");
      } else if (m.kind === "done") {
        Object.assign(t, { after: m.after, look: m.look, codec: m.codec, copy: m.copy });
        if (!plan?.go || !facts || !shrunkIsWhole(facts, m.after, plan)) end("no", "not whole");
        else end(looksRight(m.look, plan.way) ? "ok" : "no", "looks different");
      } else end("broke", `${m.name}: ${m.message}`);
    };
    if (o.signal.aborted) return stop();
    worker.postMessage({ file, role: o.role, videoType: o.videoType, to } satisfies ShrinkAsk);
  });

export async function shrinkFile(file: File, o: ShrinkOptions): Promise<Shrunk> {
  const startedAt = Date.now();
  const none = (why: string, tries = 0, t: Partial<Try> = {}): Shrunk => ({ copy: null, again: false, said: story(why, tries, t) });
  const story = (why: string, tries: number, { facts, plan, after, look, codec }: Partial<Try>): ShrinkStory => ({
    why,
    tries,
    s: Math.round((Date.now() - startedAt) / 1000),
    ...(facts ? { facts } : {}),
    ...(plan ? { plan } : {}),
    ...(after ? { after } : {}),
    ...(look ? { look } : {}),
    ...(codec ? { codec } : {}),
  });
  if (!canShrink()) return none("this browser can't");
  const kept = await keptSmall(file);
  if (kept) return { copy: kept, again: true, said: story("made earlier", 0, {}) };
  if (risky()) return none(SHUT_DOWN);
  const dir = await root();
  const name = fileName(file);
  const work = atWork();
  let tries = 0;
  let counted = 0;
  let t: Try;
  try {
    for (;;) {
      work.beat();
      t = await oneTry(file, name, dir !== null, o, work.beat);
      tries++;
      if (!t.slept) counted++;
      if (t.end !== "broke" || o.signal.aborted || counted >= 2 || tries >= MAX_TRIES) break;
      // The screen locked under it, or the chip was busy: again, after the last try let go of its file.
      o.onProgress(0);
      await new Promise((done) => setTimeout(done, 500));
      await inView(o.signal);
    }
    const copy = t.end === "ok" ? (t.copy ?? (dir ? await asFile(dir, name) : null)) : null;
    work.end(copy !== null);
    if (copy) {
      try {
        window.localStorage.setItem(SMALL_KEY, JSON.stringify(withSmall(small(), { name: file.name, from: file.size, size: copy.size, at: Date.now() })));
      } catch {
        /* storage blocked: it's only not recognised the next time */
      }
      return { copy, again: false, said: story("smaller", tries, t) };
    }
  } catch (err) {
    work.end(false);
    t = { end: "no", why: `page: ${String((err as Error)?.message ?? err).slice(0, 120)}`, slept: false };
  }
  await dir?.removeEntry(name).catch(() => {});
  return none(t.why, tries, t);
}

/** Resolves once the page is in view (a phone gives its video chip to the app on screen only), or it's stopped. */
const inView = (signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const look = () => {
      if (document.visibilityState !== "visible" && !signal.aborted) return;
      document.removeEventListener("visibilitychange", look);
      signal.removeEventListener("abort", look);
      resolve();
    };
    document.addEventListener("visibilitychange", look);
    signal.addEventListener("abort", look);
    look();
  });
