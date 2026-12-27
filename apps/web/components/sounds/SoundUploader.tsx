"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { SOUND_ACCEPT, SOUND_MAX_BYTES, TOO_BIG } from "../../lib/sounds/limits.js";
import { ChoiceChips } from "../ui/ChoiceChips.js";
import { Button, Input } from "../ui/index.js";
import { USE_OPTIONS, type Use } from "./use-label.js";

interface Item {
  name: string;
  /** null = still to send. */
  result: string | null;
  bad?: boolean;
}

/** Sends one file; returns what to say about it. */
async function send(file: File, use: Use, title: string): Promise<{ text: string; bad?: boolean }> {
  if (file.size > SOUND_MAX_BYTES) return { text: TOO_BIG, bad: true };
  try {
    const q = new URLSearchParams({ name: file.name, use, ...(title ? { title } : {}) });
    // Read first: an iPhone can send a picked file itself as an empty body (lib/library/direct-upload.ts).
    const res = await fetch(`/app/media/sound?${q}`, { method: "POST", body: await file.arrayBuffer(), headers: { "Content-Type": "application/octet-stream" } });
    const out = (await res.json().catch(() => null)) as { id?: string; already?: boolean; error?: string } | null;
    if (res.ok && out?.id) return { text: out.already ? "Already in your sounds" : "Added" };
    return { text: out?.error ?? "Your sign-in may have ended. Reload the page and try again.", bad: true };
  } catch {
    return { text: "It couldn't be sent. Check your connection and try again.", bad: true };
  }
}

/** Pick one or many files, say what they're for, send them one by one. A file that fails doesn't stop the rest. */
export function SoundUploader() {
  const router = useRouter();
  /** A new number empties the file field. */
  const [round, setRound] = useState(0);
  const [files, setFiles] = useState<File[]>([]);
  const [use, setUse] = useState<Use>("any");
  const [title, setTitle] = useState("");
  const [items, setItems] = useState<Item[]>([]);
  const [at, setAt] = useState<number | null>(null);

  const upload = async () => {
    setItems(files.map((f) => ({ name: f.name, result: null })));
    const again: File[] = [];
    for (const [i, f] of files.entries()) {
      setAt(i);
      const r = await send(f, use, files.length === 1 ? title.trim() : "");
      if (r.bad) again.push(f);
      setItems((cur) => cur.map((x, k) => (k === i ? { ...x, result: r.text, bad: r.bad } : x)));
    }
    setAt(null);
    setFiles(again); // what failed stays picked, so one tap tries it again
    if (!again.length) {
      setTitle("");
      setRound((n) => n + 1);
    }
    router.refresh();
  };

  const busy = at !== null;
  const many = files.length > 1;
  return (
    <div className="flex flex-col gap-4">
      <Input
        key={round}
        label="Sound files (up to 60 MB each)"
        helper="Pick as many as you like. A saved video works too: only its sound is used."
        type="file"
        multiple
        accept={SOUND_ACCEPT}
        disabled={busy}
        onChange={(e) => {
          setFiles([...(e.target.files ?? [])]);
          setItems([]);
        }}
      />
      <ChoiceChips legend={many ? "What are they for?" : "What is it for?"} name="use" options={USE_OPTIONS} value={use} onChange={setUse} columns="grid-cols-3" disabled={busy} />
      {files.length === 1 ? <Input label="Name (optional)" maxLength={80} autoComplete="off" value={title} disabled={busy} onChange={(e) => setTitle(e.target.value)} /> : null}
      <Button variant="solid" disabled={busy || !files.length} onClick={() => void upload()} className="sm:self-start">
        {busy ? `Sending ${at + 1} of ${items.length}…` : items.length && files.length ? "Try again" : many ? `Upload ${files.length} sounds` : "Upload"}
      </Button>
      {items.length ? (
        <ul role="status" className="flex flex-col gap-2 text-[14px]">
          {items.map((x, i) => (
            <li key={`${i}-${x.name}`} className="flex flex-col">
              <span className="overflow-hidden text-ellipsis whitespace-nowrap font-semibold text-ds-text">{x.name}</span>
              <span className={x.bad ? "text-ds-danger" : "text-ds-muted"}>{x.result ?? (i === at ? "Sending…" : "Waiting")}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
