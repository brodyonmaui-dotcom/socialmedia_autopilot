"use client";

import Link from "next/link";
import { useState } from "react";
import type { UploadEngine, UploadRow, UploadState } from "../../lib/library/upload-engine.js";
import { CAMERA_TIP, doneNote, formatBytes, KEEP_OPEN_HINT, overallProgress, PROXY_NOTICE, speedText, startState, statusLabel, uploadClipHref, type UploadChoices } from "../../lib/library/upload-queue.js";
import { ASK_PLACEHOLDER, ASK_STYLES, ASK_TALK_PLACEHOLDER, askStyle } from "../../lib/review/asks.js";
import { SayBox } from "../review/SayBox.js";
import { Button, ButtonLink, cx, FOCUS, Icon, IconButton, InlineNotice, Select, Thumb } from "../ui/index.js";
import { ProgressBar } from "../ui/ProgressBar.js";

const GOING: ReadonlySet<UploadRow["status"]> = new Set(["waiting", "shrinking", "uploading", "paused"]);

/** What has been picked, how far it is, and what Claude should make of it. */
export function UploadQueue({ engine, state, choices, onChooseAgain }: { engine: UploadEngine; state: UploadState; choices: UploadChoices; onChooseAgain: () => void }) {
  const { rows, paused, waitingFor } = state;
  const going = rows.filter((r) => r.queued && GOING.has(r.status) && !r.needsFile);
  const ready = rows.filter((r) => !r.queued && r.status === "waiting");
  const overall = going.length ? overallProgress(rows) : null;
  // One video has its own bar; before anything goes up, a bar at 0% only looks stuck.
  const bar = overall && overall.total > 1 && rows.some((r) => r.queued && (r.status === "uploading" || r.status === "processing" || r.status === "done")) ? overall : null;
  const speed = overall && rows.some((r) => r.status === "uploading") ? speedText(engine.bps(), overall.left) : "";
  const start = startState(choices, ready.length);
  return (
    <section aria-labelledby="queue-title" className="rounded-ds-lg border border-ds-line bg-ds-card">
      <div className="flex flex-wrap items-center gap-2 border-b border-ds-line px-4 py-3 lg:px-5">
        <h2 id="queue-title" className="ds-heading mr-auto text-ds-text">
          Your uploads <span className="ds-num font-normal text-ds-muted">{rows.length}</span>
        </h2>
        {ready.length ? (
          <Button size="sm" disabled={!start.canStart} onClick={() => engine.start(choices)}>
            Upload {ready.length} {ready.length === 1 ? "file" : "files"} · {formatBytes(ready.reduce((n, r) => n + r.size, 0))}
          </Button>
        ) : null}
        {going.length ? (
          <Button size="sm" variant="outline" onClick={() => (paused ? engine.goOn() : engine.pause())}>
            {paused ? "Continue" : "Pause"}
          </Button>
        ) : null}
      </div>
      {ready.length && start.hint ? (
        <p className="flex items-center gap-1.5 border-b border-ds-line px-4 py-2.5 text-[14px] font-semibold text-ds-warn lg:px-5" role="status">
          <Icon name="alert" size={14} className="shrink-0" />
          {start.hint}
        </p>
      ) : null}
      {going.length && waitingFor ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-ds-line px-4 py-3 lg:px-5" role="status">
          <p className="min-w-0 flex-1 basis-52 text-[14px] text-ds-text">
            {waitingFor === "sign-in" ? "Your sign-in ended. Sign in, come back here, and it goes on where it stopped." : "The app can't be reached right now. Nothing is lost: it goes on by itself when the connection is back."}
          </p>
          {waitingFor === "sign-in" ? (
            <ButtonLink href="/login" size="sm" variant="outline">
              Sign in
            </ButtonLink>
          ) : (
            <Button size="sm" variant="outline" onClick={engine.wake}>
              Try now
            </Button>
          )}
        </div>
      ) : null}
      {overall ? (
        <div className="flex flex-col gap-2 border-b border-ds-line px-4 py-3 lg:px-5">
          {bar ? (
            <>
              <div className="flex items-baseline justify-between gap-3 text-[14px]">
                <span className="ds-num font-semibold text-ds-text">{bar.text}</span>
                <span className="ds-num text-ds-muted">{Math.round(bar.fraction * 100)}%</span>
              </div>
              <ProgressBar size="lg" value={bar.fraction} label="Overall upload" paused={paused || waitingFor !== null} />
            </>
          ) : null}
          {speed ? <p className="ds-num text-[14px] font-semibold text-ds-text">{speed}</p> : null}
          {waitingFor ? null : <p className="text-[13px] text-ds-muted">{KEEP_OPEN_HINT}</p>}
          {state.viaServer ? <p className="text-[13px] text-ds-muted">{PROXY_NOTICE}</p> : null}
        </div>
      ) : null}
      <ul aria-label="Upload queue" className="divide-y divide-ds-line">
        {rows.map((r) => (
          <QueueRow key={r.key} engine={engine} row={r} choices={choices} onChooseAgain={onChooseAgain} />
        ))}
      </ul>
      {state.heavy ? <p className="border-t border-ds-line px-4 py-3 text-[13px] leading-snug text-ds-muted lg:px-5">{CAMERA_TIP}</p> : null}
    </section>
  );
}

function QueueRow({ engine, row: r, choices, onChooseAgain }: { engine: UploadEngine; row: UploadRow; choices: UploadChoices; onChooseAgain: () => void }) {
  const [sure, setSure] = useState(false);
  const going = r.queued === true && GOING.has(r.status);
  const canStart = startState(r.role ? { ...choices, videoType: r.videoType ?? null, exampleFor: r.exampleFor } : choices, 1).canStart;
  const color = r.status === "failed" ? "text-ds-danger" : r.needsFile || r.status === "already" || r.status === "duplicate" ? "text-ds-warn" : r.status === "done" ? "text-ds-accent-fg" : "text-ds-muted";
  const href = uploadClipHref(r);
  const forClaude = r.queued && r.role === "raw" && !r.exampleFor && !r.needsFile && (going || r.status === "processing" || r.status === "done");
  return (
    <li className="flex flex-col gap-2 px-4 py-3 lg:px-5">
      <div className="flex items-start gap-3">
        {r.status === "done" && r.mediaId ? <Thumb mediaId={r.mediaId} alt={`${r.name} poster`} className="w-[36px] shrink-0" /> : null}
        <div className="min-w-0 flex-1">
          <p className="truncate text-[15px] font-semibold text-ds-text">{r.name}</p>
          <p className="truncate text-[13px] text-ds-muted">
            <span className="ds-num">{r.size !== r.from ? `${formatBytes(r.size)}, was ${formatBytes(r.from)}` : formatBytes(r.size)}</span>
            {r.folder ? <span> · Folder {r.folder}</span> : null}
          </p>
          <p className={cx("ds-num text-[14px]", color)}>{doneNote(r) ?? statusLabel(r)}</p>
          {r.error ? <p className="text-[14px] text-ds-danger">{r.error}</p> : null}
        </div>
        <IconButton icon="x" bare label={going ? `Cancel ${r.name}` : `Take ${r.name} off the list`} onClick={() => (going ? setSure(true) : engine.remove(r.key))} className="-mr-3 -mt-2" />
      </div>
      {r.status === "uploading" || r.status === "shrinking" || (r.status === "paused" && !r.needsFile) ? (
        <ProgressBar value={r.progress} label={`${r.name} ${r.status === "shrinking" ? "being made smaller" : "upload"}`} paused={r.status === "paused"} />
      ) : null}
      {sure && going ? (
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Cancel this upload?">
          <span className="text-[14px] text-ds-text">Cancel this one?</span>
          <Button size="sm" variant="outline" tone="danger" onClick={() => engine.cancel(r.key)}>
            Cancel it
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setSure(false)}>
            Keep going
          </Button>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2 empty:hidden">
        {r.needsFile ? (
          <Button size="sm" onClick={onChooseAgain}>
            Choose it again
          </Button>
        ) : null}
        {r.status === "shrinking" ? (
          <Button size="sm" variant="ghost" onClick={() => engine.asIs(r.key)} aria-label={`Send ${r.name} at full size`} className="-ml-4">
            Skip this, send all {formatBytes(r.from)}
          </Button>
        ) : null}
        {r.status === "failed" || r.status === "cancelled" || r.status === "already" ? (
          <Button size="sm" variant="outline" disabled={!canStart} onClick={() => engine.retry(r.key, choices)}>
            {r.status === "already" ? "Upload it anyway" : "Try again"}
          </Button>
        ) : null}
        {href ? (
          <ButtonLink href={href} size="sm" variant="outline" aria-label={`Show ${r.name} in the library`}>
            Show it
          </ButtonLink>
        ) : null}
      </div>
      {forClaude ? <RowNote engine={engine} row={r} /> : null}
    </li>
  );
}

/** "Tell Claude what to make": a style and his words, while the video is still going up or after. */
function RowNote({ engine, row }: { engine: UploadEngine; row: UploadRow }) {
  const [open, setOpen] = useState(false);
  const [style, setStyle] = useState("");
  const [words, setWords] = useState("");
  const [talking, setTalking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const said = row.ask && (row.ask.style || row.ask.words) ? row.ask : null;
  const sent = said !== null && row.status === "done"; // it's on Claude's list now, and changed there

  const show = () => {
    setStyle(said?.style ?? "");
    setWords(said?.words ?? "");
    setError(null);
    setOpen(true);
  };
  const save = async () => {
    setBusy(true);
    const problem = await engine.ask(row.key, { style, words: words.trim() });
    setBusy(false);
    setError(problem);
    if (!problem) setOpen(false);
  };

  if (!open)
    return said ? (
      <div className="flex items-start gap-2 rounded-ds-md bg-ds-raised px-3 py-2 text-[14px]">
        <Icon name="check" size={16} className="mt-0.5 shrink-0 text-ds-accent-fg" />
        <p className="min-w-0 flex-1 text-ds-text">
          <span className="font-semibold">Claude makes this: {askStyle(said.style).label}</span>
          {said.words ? <span className="line-clamp-2 text-ds-muted">{said.words}</span> : null}
        </p>
        {sent ? (
          <Link href="/review" className={cx("-my-2 -mr-1 inline-flex min-h-11 shrink-0 items-center rounded-ds-sm px-1 font-semibold text-ds-accent-fg", FOCUS)}>
            See the list
          </Link>
        ) : (
          <button type="button" onClick={show} className={cx("-my-2 -mr-1 min-h-11 shrink-0 rounded-ds-sm px-1 font-semibold text-ds-accent-fg", FOCUS)}>
            Change
          </button>
        )}
      </div>
    ) : (
      <Button size="sm" variant="outline" onClick={show} className="self-start">
        <Icon name="message" size={16} />
        Tell Claude what to make
      </Button>
    );
  return (
    <div className="flex flex-col gap-3 rounded-ds-md border border-ds-line p-3">
      <Select label="Style" value={style} onChange={(e) => setStyle(e.target.value)} helper={askStyle(style).hint}>
        {ASK_STYLES.map((s) => (
          <option key={s.value} value={s.value}>
            {s.label}
          </option>
        ))}
      </Select>
      <SayBox label="What do you want?" placeholder={row.videoType === "yap" ? ASK_TALK_PLACEHOLDER : ASK_PLACEHOLDER} helper="It keeps uploading while you type or talk." value={words} onChange={setWords} onTalking={setTalking} live />
      {error ? (
        <InlineNotice tone="danger" live>
          {error}
        </InlineNotice>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={busy || talking || (!style && !words.trim() && !said)} onClick={() => void save()}>
          {busy ? "Saving…" : "Save"}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>
          Close
        </Button>
      </div>
    </div>
  );
}
