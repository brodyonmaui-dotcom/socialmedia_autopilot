"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { checkUploadsAction, markUploadedExampleAction, startUploadAction } from "../../app/library/upload-actions.js";
import { MAX_UPLOAD_LABEL, type MediaRole, type VideoType } from "@autopilot/core";
import { browserDirectDeps, DirectRefused, rowToGoOn, sendDirect, ServerError, UploadStopped, type DirectSession } from "../../lib/library/direct-upload.js";
import {
  brokenOffText,
  CHOICES_KEY,
  classifyFiles,
  concurrencyFor,
  DEFAULT_CHOICES,
  doneNote,
  folderLabel,
  formatBytes,
  isApplePhone,
  KEEP_OPEN_HINT,
  MAX_FILES,
  needsPolling,
  overallProgress,
  PICK_GAVE_UP,
  PICK_GAVE_UP_AFTER_S,
  pickingText,
  parseSavedChoices,
  progressOf,
  PROXY_NOTICE,
  RESUME_AFTER_S,
  rowStatusFromServer,
  runPool,
  sameFile,
  serializeChoices,
  speedText,
  splitParts,
  startState,
  statusLabel,
  uploadClipHref,
  UploadRate,
  withRetry,
  type PickedFile,
  type RowStatus,
  type UploadChoices,
} from "../../lib/library/upload-queue.js";
import { clearOldSmall, dropSmall, sentSize, shrinkFile, type Shrunk } from "../../lib/library/shrink/client.js";
import { Button, ButtonLink, Checkbox, Chip, cx, Icon, InlineNotice, Thumb } from "../ui/index.js";
import { ProgressBar } from "../ui/ProgressBar.js";
import { NewVideoPanel } from "./NewVideoPanel.js";

interface Row {
  key: string;
  file: File;
  name: string;
  /** What goes up: the file's own size, or the smaller copy's once there is one. */
  size: number;
  /** The original's size, when a smaller copy goes up. */
  fullSize?: number;
  relPath: string;
  folder: string | null;
  status: RowStatus;
  /** 0..1 */
  progress: number;
  /** Ticked = will upload when you press Upload. */
  selected: boolean;
  /** Part of the current upload round (feeds the overall bar). */
  queued?: boolean;
  /** Its turn came while the server couldn't be reached: still waiting, tried again by itself. */
  stalled?: boolean;
  /** The choices this file was started with. */
  videoType?: VideoType | null;
  role?: MediaRole;
  topic?: string;
  exampleFor?: string | null;
  /** The example mark was sent (once). */
  exampleSent?: boolean;
  uploadId?: string;
  partSize?: number;
  mediaId?: string;
  error?: string;
}

const POLL_MS = 5000;
/** Longest wait for the server to open an upload. */
const START_MS = 30_000;
let seq = 0;

/** Files from a drop, folders walked (webkitGetAsEntry), each with its path under the dropped folder. */
async function filesFromDrop(e: DragEvent): Promise<Array<{ file: File; relPath: string }>> {
  const out: Array<{ file: File; relPath: string }> = [];
  const items = Array.from(e.dataTransfer.items ?? []);
  const entries = items.map((i) => (typeof i.webkitGetAsEntry === "function" ? i.webkitGetAsEntry() : null));
  if (entries.some((x) => x)) {
    const walk = async (entry: FileSystemEntry, base: string): Promise<void> => {
      if (entry.isFile) {
        const file = await new Promise<File>((res, rej) => (entry as FileSystemFileEntry).file(res, rej));
        out.push({ file, relPath: base ? `${base}/${entry.name}` : "" });
      } else if (entry.isDirectory) {
        const reader = (entry as FileSystemDirectoryEntry).createReader();
        const here = base ? `${base}/${entry.name}` : entry.name;
        for (;;) {
          const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
          if (batch.length === 0) break;
          for (const child of batch) await walk(child, here);
        }
      }
    };
    for (const en of entries) if (en) await walk(en, "");
    return out;
  }
  return Array.from(e.dataTransfer.files).map((file) => ({ file, relPath: "" }));
}

/** `brokenOff` = files an earlier visit to this page didn't finish. */
export function Uploader({ brokenOff = [] }: { brokenOff?: ReadonlyArray<{ name: string; size: number }> }) {
  const router = useRouter();
  const [rows, setRows] = useState<Row[]>([]);
  const [ignored, setIgnored] = useState(0);
  const [overLimit, setOverLimit] = useState(0);
  const [running, setRunning] = useState(false);
  const [paused, setPaused] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const rowsRef = useRef<Row[]>([]);
  rowsRef.current = rows;
  const pausedRef = useRef(false);
  const stoppedRef = useRef(false);
  const xhrs = useRef(new Set<XMLHttpRequest>());
  const lastDone = useRef(0);
  const [choices, setChoices] = useState<UploadChoices>(DEFAULT_CHOICES);
  const choicesRef = useRef(choices);
  choicesRef.current = choices;
  /** Direct upload was refused by R2 once: every later file this page session goes through the server. */
  const proxyRef = useRef(false);
  const [proxyNotice, setProxyNotice] = useState(false);
  const directSession = useRef<DirectSession>({ succeeded: false });
  /** A failure paused a direct upload: don't start the next file until the creator resumes. */
  const haltRef = useRef(false);
  /** How often a paused file was tried again by itself. */
  const autoTried = useRef(new Map<string, number>());
  const resuming = useRef(false);
  const rate = useRef(new UploadRate());
  /** Smaller copies in the making or made, by row; the next one is made while this one goes up. */
  const small = useRef(new Map<string, { work: Promise<Shrunk | null>; stop: AbortController }>());
  /** One at a time: the phone has one video chip. */
  const chip = useRef<Promise<unknown>>(Promise.resolve());
  /** The phone's picker is open, or still getting the videos ready. */
  const [picking, setPicking] = useState<{ since: number; now: number } | null>(null);
  const pickingRef = useRef(picking);
  pickingRef.current = picking;

  // Remember the last type and role on this device.
  useEffect(() => {
    try {
      setChoices((c) => ({ ...c, ...parseSavedChoices(window.localStorage.getItem(CHOICES_KEY)), topic: c.topic }));
    } catch {
      /* storage blocked: defaults */
    }
  }, []);
  const changeChoices = (c: UploadChoices) => {
    setChoices(c);
    try {
      window.localStorage.setItem(CHOICES_KEY, serializeChoices(c));
    } catch {
      /* storage blocked */
    }
  };

  useEffect(() => void clearOldSmall().catch(() => {}), []);

  // The phone's picker: count along while it's open, and say so when it hands over nothing after a long wait.
  const waitingForPhone = picking !== null;
  useEffect(() => {
    if (!waitingForPhone) return;
    const t = setInterval(() => setPicking((p) => p && { ...p, now: Date.now() }), 1000);
    return () => clearInterval(t);
  }, [waitingForPhone]);
  useEffect(() => {
    const input = fileInput.current;
    const onCancel = () => {
      const p = pickingRef.current;
      setPicking(null);
      if (p && Date.now() - p.since > PICK_GAVE_UP_AFTER_S * 1000) setMessage(PICK_GAVE_UP);
    };
    input?.addEventListener("cancel", onCancel);
    return () => input?.removeEventListener("cancel", onCancel);
  }, []);
  const chooseFiles = () => {
    setMessage(null);
    if (isApplePhone(navigator)) setPicking({ since: Date.now(), now: Date.now() });
    fileInput.current?.click();
  };

  const patch = useCallback((key: string, p: Partial<Row>) => setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...p } : r))), []);

  // ---- adding files -------------------------------------------------------------------------------------------
  const add = useCallback(async (picked: Array<{ file: File; relPath: string }>) => {
    setMessage(null);
    const room = MAX_FILES - rowsRef.current.length;
    const meta: PickedFile[] = picked.map((p) => ({ name: p.file.name, size: p.file.size, type: p.file.type, relPath: p.relPath }));
    const keep = classifyFiles(meta, room);
    const accepted = new Set(keep.accepted);
    setIgnored((n) => n + keep.ignored);
    setOverLimit((n) => n + keep.overLimit);
    const fresh: Row[] = [];
    picked.forEach((p, i) => {
      const m = meta[i]!;
      if (!accepted.has(m)) return;
      if (rowsRef.current.concat(fresh).some((r) => r.relPath === p.relPath && sameFile(r, m))) return;
      fresh.push({ key: `f${++seq}`, file: p.file, name: m.name, size: m.size, relPath: p.relPath, folder: folderLabel(p.relPath), status: "checking", progress: 0, selected: true });
    });
    if (fresh.length === 0) return;
    setRows((rs) => [...rs, ...fresh]);
    try {
      const res = await checkUploadsAction(fresh.map((r) => ({ name: r.name, size: sentSize(r) })));
      setRows((rs) =>
        rs.map((r) => {
          if (!fresh.some((f) => f.key === r.key)) return r;
          const found = res.find((x) => x.already && sameFile(x, { name: r.name, size: sentSize(r) }));
          return found ? { ...r, status: "already", selected: false, mediaId: found.mediaId } : { ...r, status: "waiting" };
        }),
      );
    } catch {
      setRows((rs) => rs.map((r) => (fresh.some((f) => f.key === r.key) ? { ...r, status: "waiting" } : r)));
      setMessage("Couldn't check for repeats. You can still upload; repeats are caught after processing.");
    }
  }, []);

  const onPick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const list = Array.from(e.target.files ?? []);
    e.target.value = "";
    setPicking(null);
    void add(list.map((file) => ({ file, relPath: (file as File & { webkitRelativePath?: string }).webkitRelativePath ?? "" })));
  };

  const onDrop = async (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    void add(await filesFromDrop(e));
  };

  // ---- uploading ----------------------------------------------------------------------------------------------
  const waitIfPaused = async () => {
    while (pausedRef.current && !stoppedRef.current) await new Promise((r) => setTimeout(r, 250));
  };

  const putPart = (url: string, body: Blob, onProgress: (loaded: number) => void): Promise<void> =>
    new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      xhrs.current.add(x);
      x.open("PUT", url);
      x.upload.onprogress = (ev) => onProgress(ev.loaded);
      x.onload = () => {
        xhrs.current.delete(x);
        if (x.status >= 200 && x.status < 300) resolve();
        else reject(new Error(`part ${x.status}`));
      };
      x.onerror = () => {
        xhrs.current.delete(x);
        reject(new Error("network"));
      };
      x.onabort = () => {
        xhrs.current.delete(x);
        reject(new Error("stopped"));
      };
      x.send(body);
    });

  const abortUpload = (uploadId: string) => void fetch(`/app/media/upload/${uploadId}/abort`, { method: "POST" }).catch(() => {});

  /**
   * Direct to R2: sends the missing parts and completes. A dropped connection or a locked screen does NOT abort:
   * the row becomes "Paused" and Resume asks R2 what it already holds. Cancel (and only Cancel) aborts.
   */
  const finishDirect = async (row: Row, file: File, uploadId: string, partSize: number, resume: boolean): Promise<"ok" | "paused" | "refused" | "failed" | "cancelled"> => {
    for (let again = resume; ; again = true) {
      patch(row.key, { status: "uploading", error: undefined });
      try {
        await sendDirect(browserDirectDeps(file, { shouldStop: () => stoppedRef.current || pausedRef.current, track: xhrs.current }), {
          uploadId,
          size: file.size,
          partSize,
          resume: again,
          session: directSession.current,
          onProgress: (f) => {
            rate.current.add(row.key, f * file.size, Date.now());
            patch(row.key, { progress: f });
          },
        });
        forget(row);
        autoTried.current.delete(row.key);
        patch(row.key, { status: "processing", progress: 1 });
        return "ok";
      } catch (err) {
        if (stoppedRef.current) {
          abortUpload(uploadId);
          patch(row.key, { status: "cancelled" });
          return "cancelled";
        }
        if (err instanceof UploadStopped) {
          // "Pause all": wait here, then pick up from what R2 holds.
          patch(row.key, { status: "paused" });
          await waitIfPaused();
          continue;
        }
        if (err instanceof DirectRefused) {
          abortUpload(uploadId);
          return "refused";
        }
        if (err instanceof ServerError && err.status < 500) {
          // A refusal in plain words (closed upload, bad part): final. A 5xx (storage hiccup) pauses below instead.
          abortUpload(uploadId);
          patch(row.key, { status: "failed", error: err.message });
          return "failed";
        }
        // Dropped connection, locked screen: keep the upload; Resume continues it.
        haltRef.current = true;
        patch(row.key, { status: "paused" });
        return "paused";
      }
    }
  };

  /** The smaller copy of a row's video, made once; null = the original goes. Several can be asked for, one is made at a time. */
  const smallerOf = (row: Row): Promise<Shrunk | null> => {
    const known = small.current.get(row.key);
    if (known) return known.work;
    const stop = new AbortController();
    const make = async () => {
      if (stop.signal.aborted) return null;
      return shrinkFile(row.file, {
        role: row.exampleFor ? "raw" : (row.role ?? "final"),
        signal: stop.signal,
        uploadBps: () => rate.current.bps(Date.now()),
        onProgress: (f) => setRows((rs) => rs.map((r) => (r.key === row.key && (r.status === "waiting" || r.status === "shrinking") ? { ...r, status: "shrinking", progress: f } : r))),
      });
    };
    const work = chip.current.then(make, make).catch(() => null);
    chip.current = work;
    small.current.set(row.key, { work, stop });
    void work.then((s) => setRows((rs) => rs.map((r) => (r.key !== row.key ? r : { ...r, ...(r.status === "shrinking" ? { status: "waiting" as const, progress: 0 } : {}), ...(s ? { size: s.file.size, fullSize: row.file.size } : {}) }))));
    return work;
  };
  /** It's in storage: the phone's copy can go. */
  const forget = (row: Row) => {
    if (small.current.delete(row.key)) void dropSmall(row.file).catch(() => {});
  };

  const uploadOne = async (row: Row): Promise<void> => {
    await waitIfPaused();
    if (stoppedRef.current) return;
    const file = (await smallerOf(row))?.file ?? row.file;
    await waitIfPaused();
    if (stoppedRef.current) return;
    // While this one goes up, the phone makes the next one smaller.
    const next = rowsRef.current.find((r) => r.queued && r.selected && r.status === "waiting" && r.key !== row.key);
    if (next) void smallerOf(next);
    patch(row.key, { status: "uploading", progress: 0, error: undefined, uploadId: undefined });
    let uploadId: string | undefined;
    try {
      const mode = proxyRef.current ? "proxy" : "direct";
      const opening = startUploadAction({
        name: row.name,
        size: file.size,
        type: file.type || "video/mp4",
        ...(row.relPath ? { relPath: row.relPath } : {}),
        role: row.role ?? "final",
        videoType: row.videoType ?? null,
        ...(row.topic ? { topic: row.topic } : {}),
        // F33: a style example is marked server-side at ingest (never visible as an ordinary clip).
        ...(row.exampleFor ? { exampleFor: row.exampleFor } : {}),
        mode,
      }).catch(() => null);
      const start = await Promise.race([opening, new Promise<null>((r) => setTimeout(() => r(null), START_MS))]);
      if (!start) {
        // The connection is down: this file and the ones behind it wait for it.
        if (stoppedRef.current) return patch(row.key, { status: "cancelled" });
        haltRef.current = true;
        return patch(row.key, { status: "waiting", stalled: true });
      }
      if (!start.ok) {
        setMessage(start.error);
        throw new Error(start.error);
      }
      uploadId = start.uploadId;
      patch(row.key, { uploadId, partSize: start.partSize });
      if (start.direct && mode === "direct") {
        const res = await finishDirect(row, file, uploadId, start.partSize, start.resumed === true);
        if (res !== "refused") return;
        proxyRef.current = true;
        setProxyNotice(true);
        return uploadOne(row); // this file again, through the server
      }
      if (mode === "direct") {
        // The server isn't set up for direct uploads: same quiet fallback.
        proxyRef.current = true;
        setProxyNotice(true);
      }
      let sent = 0;
      for (const part of splitParts(file.size, start.partSize)) {
        await waitIfPaused();
        if (stoppedRef.current) throw new Error("stopped");
        const blob = file.slice(part.start, part.end);
        await withRetry(() => putPart(`/app/media/upload/${uploadId}/part/${part.n}`, blob, (loaded) => {
          rate.current.add(row.key, sent + loaded, Date.now());
          patch(row.key, { progress: progressOf(file.size, sent, loaded) });
        }), {
          shouldStop: () => stoppedRef.current,
        });
        sent += part.end - part.start;
        patch(row.key, { progress: progressOf(file.size, sent) });
      }
      const res = await fetch(`/app/media/upload/${uploadId}/complete`, { method: "POST" });
      if (!res.ok) throw new Error(`complete ${res.status}`);
      forget(row);
      patch(row.key, { status: "processing", progress: 1 });
    } catch (err) {
      if (uploadId) void fetch(`/app/media/upload/${uploadId}/abort`, { method: "POST" }).catch(() => {});
      if (stoppedRef.current) patch(row.key, { status: "cancelled" });
      else patch(row.key, { status: "failed", error: (err as Error).message === "network" ? "Connection lost" : "Upload failed" });
    }
  };

  const run = async (queue: Row[], keepChoices = false) => {
    stoppedRef.current = false;
    pausedRef.current = false;
    haltRef.current = false;
    setPaused(false);
    setRunning(true);
    // The round's choices are stamped on each file as it starts.
    const c = choicesRef.current;
    const stamp = (r: Row): Row => (keepChoices ? { ...r, queued: true } : { ...r, queued: true, videoType: c.videoType, role: c.role, topic: c.topic.trim(), exampleFor: c.exampleFor });
    const stamped = queue.map((q) => stamp(rowsRef.current.find((r) => r.key === q.key) ?? q));
    setRows((rs) => rs.map((r) => (queue.some((q) => q.key === r.key) ? { ...stamp(r), status: "waiting", progress: 0, error: undefined, stalled: false } : r)));
    await runPool(stamped, concurrencyFor(proxyRef.current), uploadOne, () => stoppedRef.current || haltRef.current);
    setRunning(false);
  };

  const startAll = () => {
    if (!startState(choicesRef.current, 1).canStart) return;
    void run(rowsRef.current.filter((r) => r.selected && (r.status === "waiting" || r.status === "failed" || r.status === "cancelled")));
  };

  /** Resume a paused direct upload from what R2 already holds, then carry on with the rest of the round. */
  const resumeRow = async (key: string) => {
    const r = rowsRef.current.find((x) => x.key === key);
    if (!r || r.status !== "paused" || !r.uploadId || !r.partSize || resuming.current) return;
    resuming.current = true; // back in view and back online can come in the same moment
    stoppedRef.current = false;
    pausedRef.current = false;
    haltRef.current = false;
    setPaused(false);
    const file = (await smallerOf(r).catch(() => null))?.file ?? r.file;
    const res = await finishDirect(r, file, r.uploadId, r.partSize, true).finally(() => (resuming.current = false));
    if (res === "refused") return patch(key, { status: "failed", error: "Upload failed" });
    if (res === "ok") void runRest();
  };

  /** The files of the round that still wait. */
  const runRest = async () => {
    const rest = rowsRef.current.filter((x) => x.queued && x.selected && x.status === "waiting");
    if (rest.length > 0) await run(rest, true);
  };

  // An upload the connection or a locked screen broke off, or kept from starting, goes on by itself: at once when the page
  // or the connection is back, otherwise after a while. It never stands in the way of the files behind it for longer than it has to.
  const broken = running ? undefined : rowToGoOn(rows);
  const brokenKey = broken?.key;
  const stalled = broken?.stalled === true;
  useEffect(() => {
    if (!brokenKey) return;
    const tries = autoTried.current.get(brokenKey) ?? 0;
    const go = () => {
      if (document.visibilityState !== "visible" || pausedRef.current) return;
      autoTried.current.set(brokenKey, (autoTried.current.get(brokenKey) ?? 0) + 1);
      if (!stalled) return void resumeRow(brokenKey);
      if (resuming.current) return;
      resuming.current = true;
      void runRest().finally(() => (resuming.current = false));
    };
    const wait = RESUME_AFTER_S[tries];
    const t = wait === undefined ? undefined : setTimeout(go, wait * 1000);
    document.addEventListener("visibilitychange", go);
    window.addEventListener("online", go);
    return () => {
      clearTimeout(t);
      document.removeEventListener("visibilitychange", go);
      window.removeEventListener("online", go);
    };
    // resumeRow and runRest only read refs and stable setters, so the ones from this render stay right.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [brokenKey, stalled]);

  const togglePause = () => {
    pausedRef.current = !pausedRef.current;
    setPaused(pausedRef.current);
  };

  const stopAll = () => {
    stoppedRef.current = true;
    pausedRef.current = false;
    setPaused(false);
    xhrs.current.forEach((x) => x.abort());
    small.current.forEach((x) => x.stop.abort());
    small.current.clear();
    // A paused direct upload isn't running any more: Cancel aborts it on the server too.
    for (const r of rowsRef.current) if (r.status === "paused" && r.uploadId) abortUpload(r.uploadId);
    setRows((rs) => rs.map((r) => (r.status === "uploading" || r.status === "shrinking" || r.status === "waiting" || r.status === "paused" ? { ...r, status: "cancelled" } : r)));
  };

  // ---- processing poll ----------------------------------------------------------------------------------------
  const pollIds = needsPolling(rows).join(",");
  useEffect(() => {
    if (!pollIds) return;
    let stop = false;
    const tick = async () => {
      try {
        const res = await fetch(`/app/media/upload/status?ids=${pollIds}`, { cache: "no-store" });
        if (!res.ok || stop) return;
        const list = (await res.json()) as Array<{ id: string; status: string; mediaId?: string; error?: string }>;
        setRows((rs) =>
          rs.map((r) => {
            const s = list.find((x) => x.id === r.uploadId);
            if (!s || r.status !== "processing") return r;
            const status = rowStatusFromServer(s.status);
            return status === "processing" ? r : { ...r, status, mediaId: s.mediaId ?? r.mediaId, error: s.error ? "Processing failed" : r.error };
          }),
        );
      } catch {
        /* next tick */
      }
    };
    const t = setInterval(tick, POLL_MS);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [pollIds]);

  // New "Done" rows: refresh the Ready to post list below.
  const doneCount = rows.filter((r) => r.status === "done").length;
  useEffect(() => {
    if (doneCount > lastDone.current) router.refresh();
    lastDone.current = doneCount;
  }, [doneCount, router]);

  // F33: a "Style example" upload that is Done becomes an example (archived, never posted). Sent once per row.
  useEffect(() => {
    for (const r of rows) {
      if (r.status !== "done" || !r.mediaId || !r.exampleFor || r.exampleSent) continue;
      const { key, mediaId, exampleFor } = r;
      setRows((rs) => rs.map((x) => (x.key === key ? { ...x, exampleSent: true } : x)));
      void markUploadedExampleAction(mediaId, exampleFor).then((res) => {
        if (!res.ok) setMessage(res.error);
        else router.refresh();
      });
    }
  }, [rows, router]);

  // ---- leave warning ------------------------------------------------------------------------------------------
  const uploadingNow = rows.some((r) => r.status === "uploading" || r.status === "shrinking");
  const busy = running || uploadingNow || stalled || rows.some((r) => r.status === "paused");

  // Keep the screen awake while anything uploads (where the browser allows it); take it again when the page returns.
  useEffect(() => {
    if (!running && !uploadingNow) return;
    let sentinel: WakeLockSentinel | null = null;
    let off = false;
    const acquire = async () => {
      try {
        if (off || !("wakeLock" in navigator) || document.visibilityState !== "visible" || (sentinel && !sentinel.released)) return;
        const s = await navigator.wakeLock.request("screen");
        if (off) void s.release().catch(() => {});
        else sentinel = s;
      } catch {
        /* not allowed (low battery, unsupported): the hint still tells the creator to keep the screen open */
      }
    };
    const onVisible = () => void acquire();
    void acquire();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      off = true;
      document.removeEventListener("visibilitychange", onVisible);
      void sentinel?.release().catch(() => {});
    };
  }, [running, uploadingNow]);

  useEffect(() => {
    if (!busy) return;
    const h = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [busy]);

  const folderProps = { webkitdirectory: "", directory: "" } as Record<string, string>;
  const selected = rows.filter((r) => r.selected && (r.status === "waiting" || r.status === "failed" || r.status === "cancelled"));
  const selectedBytes = useMemo(() => selected.reduce((n, r) => n + r.size, 0), [selected]);
  const checking = rows.some((r) => r.status === "checking");
  const start = startState(choices, selected.length);
  const active = running || uploadingNow;
  const overall = overallProgress(rows);
  const speed = overall && rows.some((r) => r.status === "uploading") ? speedText(rate.current.bps(Date.now()), overall.left) : "";
  const unfinished = brokenOffText(brokenOff.filter((b) => !rows.some((r) => sameFile(r, b) || (r.name === b.name && sentSize({ name: r.name, size: r.file.size }) === b.size))));

  return (
    <section aria-labelledby="uploader-title" className="flex flex-col gap-3 lg:gap-4">
      <h2 id="uploader-title" className="sr-only">
        Upload videos
      </h2>
      <NewVideoPanel choices={choices} onChange={changeChoices} />
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        className={cx(
          "flex flex-col items-center gap-4 rounded-ds-lg border border-dashed px-4 py-10 text-center transition-colors duration-[var(--ds-dur)] ease-ds lg:py-14",
          dragging ? "border-ds-accent bg-ds-raised" : "border-ds-line-strong bg-ds-card",
        )}
      >
        <span className="grid size-12 place-items-center rounded-ds-lg border border-ds-line bg-ds-raised text-ds-text">
          <Icon name="film" size={22} />
        </span>
        <div>
          <p className="ds-heading text-ds-text">Drop videos or a whole folder here</p>
          <p className="mt-1 text-[14px] text-ds-muted">MP4, MOV or M4V, up to {MAX_UPLOAD_LABEL} each and 200 files at a time. The folder name becomes the clip&rsquo;s folder.</p>
        </div>
        <div className="flex flex-wrap justify-center gap-2">
          <Button variant="solid" onClick={chooseFiles}>
            Choose files
          </Button>
          <Button variant="outline" onClick={() => folderInput.current?.click()}>
            Choose folder
          </Button>
        </div>
        <input ref={fileInput} type="file" multiple accept="video/*" className="sr-only" tabIndex={-1} aria-label="Choose video files" onChange={onPick} />
        <input ref={folderInput} type="file" multiple className="sr-only" tabIndex={-1} aria-label="Choose a folder of videos" onChange={onPick} {...folderProps} />
        <p className="flex items-center gap-1.5 text-[13px] text-ds-muted">
          <Icon name="lock" size={14} className="shrink-0" />
          Location data is removed from every video before it&rsquo;s stored.
        </p>
      </div>

      {picking ? (
        <div role="status">
          <InlineNotice>{pickingText((picking.now - picking.since) / 1000)}</InlineNotice>
        </div>
      ) : null}
      {unfinished ? <InlineNotice>{unfinished}</InlineNotice> : null}
      {message ? <InlineNotice tone="warn">{message}</InlineNotice> : null}
      {stalled ? <InlineNotice tone="warn">No connection, so the next file is waiting. It goes on by itself when the connection is back.</InlineNotice> : null}
      {proxyNotice ? <InlineNotice>{PROXY_NOTICE}</InlineNotice> : null}
      {ignored > 0 || overLimit > 0 ? (
        <p className="text-[13px] text-ds-muted" role="status">
          {[ignored > 0 ? `${ignored} other ${ignored === 1 ? "file" : "files"} ignored` : "", overLimit > 0 ? `${overLimit} left out (200 files at a time)` : ""].filter(Boolean).join(" · ")}
        </p>
      ) : null}

      {rows.length > 0 ? (
        <div className="rounded-ds-lg border border-ds-line bg-ds-card">
          <div className="flex flex-wrap items-center gap-2 border-b border-ds-line px-4 py-3 lg:px-5">
            <h3 className="ds-heading mr-auto text-ds-text">
              Queue <span className="ds-num font-normal text-ds-muted">{rows.length}</span>
            </h3>
            {active ? (
              <>
                <Button size="sm" variant="outline" onClick={togglePause}>
                  {paused ? "Continue" : "Pause all"}
                </Button>
                <Button size="sm" variant="outline" tone="danger" onClick={stopAll}>
                  Cancel
                </Button>
              </>
            ) : (
              <Button size="sm" variant="solid" disabled={!start.canStart || checking} onClick={startAll}>
                {selected.length === 0 ? "Upload" : `Upload ${selected.length} ${selected.length === 1 ? "file" : "files"} · ${formatBytes(selectedBytes)}`}
              </Button>
            )}
          </div>
          {start.hint && !active ? (
            <p className="flex items-center gap-1.5 border-b border-ds-line px-4 py-2.5 text-[14px] font-semibold text-ds-warn lg:px-5" role="status">
              <Icon name="alert" size={14} className="shrink-0" />
              {start.hint}
            </p>
          ) : null}
          {overall && (active || busy) ? (
            <div className="flex flex-col gap-2 border-b border-ds-line px-4 py-3 lg:px-5">
              <div className="flex items-baseline justify-between gap-3 text-[14px]">
                <span className="ds-num font-semibold text-ds-text">{overall.text}</span>
                <span className="ds-num text-ds-muted">{Math.round(overall.fraction * 100)}%</span>
              </div>
              <ProgressBar size="lg" value={overall.fraction} label="Overall upload" />
              {speed ? <p className="ds-num text-[13px] text-ds-muted">{speed}</p> : null}
              {uploadingNow ? (
                <p className="flex items-center gap-1.5 text-[13px] text-ds-muted">
                  <Icon name="lock" size={14} className="shrink-0" />
                  {KEEP_OPEN_HINT}
                </p>
              ) : null}
            </div>
          ) : null}
          <ul aria-label="Upload queue" className="divide-y divide-ds-line">
            {rows.map((r) => (
              <QueueRow
                key={r.key}
                row={r}
                locked={active && (r.status === "uploading" || r.status === "shrinking" || r.status === "waiting")}
                onToggle={(v) => patch(r.key, { selected: v })}
                canRetry={startState(choices, 1).canStart}
                onRetry={() => void run([r])}
                onResume={() => void resumeRow(r.key)}
                onAsIs={() => small.current.get(r.key)?.stop.abort()}
              />
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}

function QueueRow({ row: r, locked, canRetry, onToggle, onRetry, onResume, onAsIs }: { row: Row; locked: boolean; canRetry: boolean; onToggle: (v: boolean) => void; onRetry: () => void; onResume: () => void; onAsIs: () => void }) {
  const canTick = r.status === "waiting" || r.status === "already" || r.status === "failed" || r.status === "cancelled";
  const tone = r.status === "failed" ? "danger" : r.status === "duplicate" || r.status === "already" || r.status === "paused" ? "warn" : r.status === "done" ? "accent" : "neutral";
  const showBar = r.status === "uploading" || r.status === "shrinking" || r.status === "paused";
  const note = doneNote(r);
  const clipHref = uploadClipHref(r);
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3 lg:flex-nowrap lg:gap-x-4 lg:px-5">
      <div className="flex w-full min-w-0 items-center gap-3 lg:w-auto lg:flex-1">
        {canTick ? <Checkbox label={<span className="sr-only">Upload {r.name}</span>} checked={r.selected} disabled={locked} onChange={(e) => onToggle(e.target.checked)} className="shrink-0" /> : null}
        {r.status === "done" && r.mediaId ? <Thumb mediaId={r.mediaId} alt={`${r.name} poster`} className="w-[36px] shrink-0" /> : null}
        <div className="min-w-0">
          <p className="truncate text-[15px] font-semibold text-ds-text">{r.name}</p>
          <p className="truncate text-[13px] text-ds-muted">
            <span className="ds-num">{r.fullSize ? `${formatBytes(r.size)}, was ${formatBytes(r.fullSize)}` : formatBytes(r.size)}</span>
            {r.folder ? <span> · Folder {r.folder}</span> : null}
          </p>
          {note ? <p className="truncate text-[13px] text-ds-accent-fg">{note}</p> : null}
        </div>
      </div>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-2 lg:w-[360px] lg:flex-none lg:flex-nowrap lg:justify-end">
        {showBar ? <ProgressBar value={r.progress} label={`${r.name} ${r.status === "shrinking" ? "being made smaller" : "upload"}`} paused={r.status === "paused"} className="min-w-[80px] flex-1" /> : null}
        <Chip tone={tone} size="sm">
          {statusLabel(r)}
          {r.status === "failed" && r.error ? ` · ${r.error}` : ""}
        </Chip>
        {clipHref ? (
          <ButtonLink href={clipHref} size="sm" variant="outline" aria-label={`Show ${r.name} in the library`}>
            Show it
          </ButtonLink>
        ) : null}
        {r.status === "shrinking" ? (
          <Button size="sm" variant="outline" onClick={onAsIs} aria-label={`Send ${r.name} as it is`}>
            Send as is
          </Button>
        ) : null}
        {r.status === "paused" ? (
          <Button size="sm" variant="solid" onClick={onResume} aria-label={`Resume ${r.name}`}>
            Resume
          </Button>
        ) : null}
        {r.status === "failed" || r.status === "cancelled" ? (
          <Button size="sm" variant="outline" onClick={onRetry} disabled={locked || !canRetry} aria-label={`Retry ${r.name}`}>
            Retry
          </Button>
        ) : null}
      </div>
    </li>
  );
}
