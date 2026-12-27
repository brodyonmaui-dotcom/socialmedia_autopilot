"use client";

import { MAX_UPLOAD_LABEL } from "@autopilot/core";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useSyncExternalStore, type ChangeEvent, type DragEvent } from "react";
import { NOTHING, type PickVia } from "../../lib/library/upload-engine.js";
import {
  brokenOffText,
  CHOICES_KEY,
  DEFAULT_CHOICES,
  INTO_FILES,
  INTO_FILES_MANY,
  isApplePhone,
  parseSavedChoices,
  PICK_GAVE_UP,
  PICK_TYPE_HINT,
  pickingText,
  serializeChoices,
  startState,
  type UploadChoices,
} from "../../lib/library/upload-queue.js";
import { uploads } from "../../lib/library/upload-world.js";
import { Button, cx, FOCUS, Icon, InlineNotice } from "../ui/index.js";
import { NewVideoPanel } from "./NewVideoPanel.js";
import { UploadQueue } from "./UploadQueue.js";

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

const onServer = () => NOTHING;
const listen = (heard: () => void) => uploads().subscribe(heard);
const look = () => uploads().get();
/** A phone or tablet: picking a video there starts it, there is no second button. */
const touch = () => window.matchMedia("(pointer: coarse)").matches;

/**
 * The Upload page: what it is, what happens with it, pick, and the queue. The queue itself (upload-engine.ts) belongs to
 * the open app, not to this page: it goes on while he looks at other pages, and after a reload.
 * `brokenOff` = files some device didn't finish; `apple` = an iPhone or iPad, as far as the server can tell.
 */
export function Uploader({ brokenOff = [], apple: asked = false }: { brokenOff?: readonly string[]; apple?: boolean }) {
  const router = useRouter();
  const state = useSyncExternalStore(listen, look, onServer);
  const [apple, setApple] = useState(asked);
  const [choices, setChoices] = useState<UploadChoices>(DEFAULT_CHOICES);
  const [noType, setNoType] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [now, setNow] = useState(0);
  const lastVia = useRef<PickVia>("files");
  const filesInput = useRef<HTMLInputElement>(null);
  const photosInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const top = useRef<HTMLElement>(null);
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setApple(isApplePhone(navigator));
    try {
      setChoices(parseSavedChoices(window.localStorage.getItem(CHOICES_KEY)));
    } catch {
      /* storage blocked: the defaults */
    }
    uploads().wake(); // back from signing in
  }, []);
  const change = (c: UploadChoices) => {
    setChoices(c);
    setNoType(false);
    try {
      window.localStorage.setItem(CHOICES_KEY, serializeChoices(c));
    } catch {
      /* storage blocked: only this visit */
    }
  };

  // Something came in: "Ready to post" below shows it.
  const done = state.rows.filter((r) => r.status === "done").length;
  const seen = useRef(done);
  useEffect(() => {
    if (done > seen.current) router.refresh();
    seen.current = done;
  }, [done, router]);

  // The picker is open: count along. Closed without a pick, some browsers say nothing, but then he taps on the page again.
  const picking = state.picking;
  useEffect(() => {
    if (!picking) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    const tapped = () => {
      if (Date.now() - picking.since > 2000) uploads().pickerClosed(0);
    };
    window.addEventListener("pointerdown", tapped);
    return () => {
      clearInterval(t);
      window.removeEventListener("pointerdown", tapped);
    };
  }, [picking]);
  useEffect(() => {
    const none = () => uploads().pickerClosed(0);
    const inputs = [filesInput.current, photosInput.current, folderInput.current];
    inputs.forEach((i) => i?.addEventListener("cancel", none));
    return () => inputs.forEach((i) => i?.removeEventListener("cancel", none));
  }, []);

  const pick = (via: PickVia, again = false) => {
    if (!again && touch() && !startState(choices, 1).canStart) {
      setNoType(true);
      panel.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    lastVia.current = via;
    uploads().pickerOpened(via);
    (via === "photos" ? photosInput : via === "folder" ? folderInput : filesInput).current?.click();
  };
  const picked = async (files: Array<{ file: File; relPath: string }>, via: PickVia) => {
    if (files.length === 0) return uploads().pickerClosed(0);
    const adding = uploads().add(files, { choices, go: touch() && startState(choices, 1).canStart, via });
    requestAnimationFrame(() => top.current?.scrollIntoView({ behavior: "smooth", block: "start" }));
    await adding;
  };
  const onPick = (via: PickVia) => (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []).map((file) => ({ file, relPath: file.webkitRelativePath }));
    e.target.value = ""; // so the same video can be picked again
    void picked(files, via);
  };
  const onDrop = async (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    void picked(await filesFromDrop(e), "drop");
  };

  const unfinished = brokenOffText(brokenOff.filter((name) => !state.rows.some((r) => r.name === name)));
  const left = [
    state.ignored > 0 ? `${state.ignored} other ${state.ignored === 1 ? "file" : "files"} ignored: only MP4, MOV and M4V up to ${MAX_UPLOAD_LABEL}` : "",
    state.overLimit > 0 ? `${state.overLimit} left out (200 files at a time)` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <section aria-label="Upload videos" ref={top} className="flex scroll-mt-20 flex-col gap-3 lg:gap-4">
      {state.message && state.message !== PICK_GAVE_UP ? (
        <InlineNotice tone="warn" live>
          {state.message}
        </InlineNotice>
      ) : null}
      {left ? (
        <p className="text-[13px] text-ds-muted" role="status">
          {left}
        </p>
      ) : null}
      {state.rows.length ? <UploadQueue engine={uploads()} state={state} choices={choices} onChooseAgain={() => pick(lastVia.current, true)} /> : null}

      <div ref={panel} className="scroll-mt-20">
        <NewVideoPanel choices={choices} onChange={change} />
      </div>
      {noType ? (
        <InlineNotice tone="warn" live>
          {PICK_TYPE_HINT}: tap Yap, Workout, Physique or Trading.
        </InlineNotice>
      ) : null}
      {unfinished ? <InlineNotice tone="warn">{unfinished}</InlineNotice> : null}

      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        className={cx("flex flex-col gap-4 rounded-ds-lg border p-4 transition-colors duration-[var(--ds-dur)] ease-ds lg:p-5", dragging ? "border-ds-accent bg-ds-raised" : "border-ds-line bg-ds-card")}
      >
        {/* Next to the buttons: that's what he looks at when the picker closes and the phone is still converting. */}
        {picking ? (
          <div role="status">
            <InlineNotice icon="clock">{pickingText(picking.via, Math.max(0, now - picking.since) / 1000)}</InlineNotice>
          </div>
        ) : state.message === PICK_GAVE_UP ? (
          <InlineNotice tone="warn" live>
            {PICK_GAVE_UP}
          </InlineNotice>
        ) : null}
        {apple ? (
          <>
            <div>
              <Button size="lg" block onClick={() => pick("files")}>
                Choose from Files
              </Button>
              <p className="mt-1.5 text-[13px] leading-snug text-ds-muted">Best for long videos: nothing to convert, it starts right away.</p>
            </div>
            <div>
              <Button size="lg" block variant="outline" onClick={() => pick("photos")}>
                Choose from Photos
              </Button>
              <p className="mt-1.5 text-[13px] leading-snug text-ds-muted">Fine for short clips. Your iPhone converts each video first, so a long one looks frozen for minutes.</p>
            </div>
            <details className="rounded-ds-md border border-ds-line">
              <summary className={cx("flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 px-3 text-[15px] font-semibold text-ds-text [&::-webkit-details-marker]:hidden", FOCUS)}>
                How do I get a video into Files?
                <Icon name="chevronDown" size={18} className="shrink-0 text-ds-muted" />
              </summary>
              <ol className="flex list-decimal flex-col gap-1.5 px-3 pb-2 pl-8 text-[15px] leading-snug text-ds-text">
                {INTO_FILES.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ol>
              <p className="px-3 pb-3 text-[14px] leading-snug text-ds-muted">{INTO_FILES_MANY}</p>
            </details>
          </>
        ) : (
          <div className="flex flex-col items-center gap-4 py-4 text-center lg:py-8">
            <div>
              <p className="ds-heading hidden text-ds-text pointer-fine:block">Drop videos or a whole folder here</p>
              <p className="mt-1 text-[14px] text-ds-muted">
                MP4, MOV or M4V, up to {MAX_UPLOAD_LABEL} each. <span className="hidden pointer-fine:inline">The folder name becomes the clip&rsquo;s folder.</span>
              </p>
            </div>
            <div className="flex flex-wrap justify-center gap-2">
              <Button onClick={() => pick("files")}>Choose files</Button>
              <span className="hidden pointer-fine:block">
                <Button variant="outline" onClick={() => pick("folder")}>
                  Choose folder
                </Button>
              </span>
            </div>
          </div>
        )}
        {/* "application/octet-stream" makes an iPhone open Files right away; "video/*" makes it offer Photos. */}
        <input ref={filesInput} type="file" multiple accept={apple ? "application/octet-stream" : "video/*"} className="sr-only" tabIndex={-1} aria-label="Choose video files" onChange={onPick("files")} />
        <input ref={photosInput} type="file" multiple accept="video/*" className="sr-only" tabIndex={-1} aria-label="Choose videos from Photos" onChange={onPick("photos")} />
        <input ref={folderInput} type="file" multiple className="sr-only" tabIndex={-1} aria-label="Choose a folder of videos" onChange={onPick("folder")} {...({ webkitdirectory: "", directory: "" } as Record<string, string>)} />
        <p className="flex items-center gap-1.5 text-[13px] text-ds-muted">
          <Icon name="lock" size={14} className="shrink-0" />
          Location data is removed from every video before it&rsquo;s stored.
        </p>
      </div>
    </section>
  );
}
