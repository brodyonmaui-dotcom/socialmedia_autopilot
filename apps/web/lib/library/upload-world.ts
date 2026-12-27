/** The browser's side of the upload queue: our server, storage, the video chip, this device's memory, the screen. */
import { askServer, browserDirectDeps, PARTS_IN_FLIGHT, PARTS_THROUGH_SERVER, sendDirect } from "./direct-upload.js";
import { clearOldSmall, dropSmall, keptSmall, sentSize, shrinkFile } from "./shrink/client.js";
import { UploadDiary } from "./upload-diary.js";
import { UploadEngine, type StartAnswer, type UploadState, type UploadWorld } from "./upload-engine.js";
import { readKept, writeKept } from "./upload-kept.js";

const CHECK_MS = 10_000;

/** After a reload the page that was here before may hold on to it for a moment. */
const TAB_WAIT_MS = 1500;

/** Two open tabs would send the same video twice: only one of them keeps the list and takes it up again. */
function onlyTab(): Promise<boolean> {
  if (!navigator.locks) return Promise.resolve(true);
  return new Promise((resolve) => {
    const wait = AbortSignal.timeout(TAB_WAIT_MS);
    navigator.locks
      .request("ap.uploads", { signal: wait }, () => {
        resolve(true);
        return new Promise<void>(() => {}); // held as long as this tab lives
      })
      .catch(() => resolve(!wait.aborted));
  });
}

function browserWorld(diary: UploadDiary): UploadWorld {
  let keeps = false;
  return {
    check: (files) => askServer("check", { post: { files }, ms: CHECK_MS }),
    start: (f) => askServer<StartAnswer>("start", { post: f }),
    async send({ file, open, resume, signal, session, onProgress }) {
      const track = new Set<XMLHttpRequest>();
      const stop = () => track.forEach((x) => x.abort());
      signal.addEventListener("abort", stop);
      try {
        return await sendDirect(browserDirectDeps(file, { shouldStop: () => signal.aborted, track, server: !open.direct }), {
          uploadId: open.uploadId,
          partSize: open.partSize,
          size: file.size,
          resume,
          session,
          onProgress,
          lanes: open.direct ? PARTS_IN_FLIGHT : PARTS_THROUGH_SERVER,
        });
      } finally {
        signal.removeEventListener("abort", stop);
      }
    },
    status: (ids) => askServer(`status?ids=${ids.join(",")}`),
    tell: async (uploadId, ask) => void (await askServer("ask", { post: { uploadId, ...ask } })),
    abort: (uploadId) => void askServer(`${uploadId}/abort`, { post: {} }).catch(() => {}),
    shrink: shrinkFile,
    sentSize,
    keptSmall,
    dropSmall,
    async load() {
      keeps = await onlyTab();
      return keeps ? readKept() : [];
    },
    save: (rows) => {
      if (keeps) writeKept(rows);
    },
    inView: () => document.visibilityState === "visible",
    note: diary.note,
  };
}

/** Something is on its way, or the phone's picker is getting videos ready. */
export const busyWith = (s: UploadState): boolean => s.picking !== null || s.rows.some((r) => r.status === "uploading" || r.status === "shrinking" || (r.queued && !r.needsFile && (r.status === "waiting" || r.status === "paused")));

/** Keeps the screen on while there's something to send (a locked phone stops everything), and warns before the page is closed. */
function watchOver(engine: UploadEngine, diary: UploadDiary): void {
  let light: WakeLockSentinel | null = null;
  let asking = false;
  let hiddenAt = 0;
  const keepOn = async () => {
    const want = busyWith(engine.get()) && document.visibilityState === "visible";
    if (!want) {
      void light?.release().catch(() => {});
      light = null;
      return;
    }
    if (asking || (light && !light.released) || !("wakeLock" in navigator)) return;
    asking = true;
    light = await navigator.wakeLock.request("screen").catch(() => null); // low battery: the page says to keep the screen on
    asking = false;
  };
  engine.subscribe(() => void keepOn());
  document.addEventListener("visibilitychange", () => {
    const busy = busyWith(engine.get());
    if (document.visibilityState === "visible") {
      if (busy && hiddenAt) diary.note("back in view", { s: Math.round((Date.now() - hiddenAt) / 1000) });
      hiddenAt = 0;
      engine.wake();
    } else if (busy) hiddenAt = Date.now();
    void keepOn();
  });
  window.addEventListener("online", engine.wake);
  window.addEventListener("beforeunload", (e) => {
    if (!busyWith(engine.get())) return;
    e.preventDefault();
    e.returnValue = "";
  });
}

let one: UploadEngine | null = null;
/** The queue of this open app (browser only). */
export function uploads(): UploadEngine {
  if (one) return one;
  const diary = new UploadDiary();
  one = new UploadEngine(browserWorld(diary));
  watchOver(one, diary);
  void one.restore();
  void clearOldSmall().catch(() => {});
  return one;
}
