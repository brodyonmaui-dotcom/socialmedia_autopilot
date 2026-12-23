"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { micError, startRecording, type Recording } from "../../lib/dictation/record.js";
import { clock, DICTATE_MAX_S } from "../../lib/dictation/wav.js";
import { Button, Icon } from "../ui/index.js";

const URL_DICTATE = "/app/media/dictate";
const NO_WORDS = "I didn't hear any words. Try again a little closer to the phone.";

/** One WAV in, its words out ("" = none heard). Throws with the sentence to show. */
async function send(wav: ArrayBuffer): Promise<string> {
  const res = await fetch(URL_DICTATE, { method: "POST", body: wav, headers: { "Content-Type": "audio/wav" } });
  const out = (await res.json().catch(() => null)) as { text?: string; error?: string } | null;
  if (res.ok && out) return out.text ?? "";
  throw new Error(out?.error ?? "Your sign-in may have ended. Reload the page and try again.");
}

type State = "idle" | "starting" | "recording" | "writing";

/**
 * Talk instead of type: tap, speak, tap again, and the words land in the box, where they can still be changed.
 * `onBusy` tells the form to wait. Unmounting (the sheet closed) drops the recording.
 */
export function DictateButton({ onText, onBusy }: { onText: (spoken: string) => void; onBusy?: (busy: boolean) => void }) {
  const [state, setState] = useState<State>("idle");
  const [seconds, setSeconds] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [soFar, setSoFar] = useState("");
  const rec = useRef<Recording | null>(null);
  const alive = useRef(true);
  const busy = useRef(onBusy);
  const text = useRef(onText);
  busy.current = onBusy;
  text.current = onText;

  useEffect(() => {
    alive.current = true;
    void fetch(URL_DICTATE).catch(() => {}); // loads the speech model while he thinks about what to say
    return () => {
      alive.current = false;
      rec.current?.cancel();
      rec.current = null;
      busy.current?.(false);
    };
  }, []);
  useEffect(() => busy.current?.(state !== "idle"), [state]);

  const finish = useCallback(async () => {
    const r = rec.current;
    if (!r) return;
    rec.current = null;
    setState("writing");
    let problem: string | null = null;
    try {
      const { words, wav } = await r.stop();
      const all = words || (await send(await wav()));
      if (!alive.current) return;
      if (all) text.current(all);
      else problem = NO_WORDS;
    } catch (err) {
      problem = err instanceof TypeError || err instanceof DOMException ? "The recording couldn't be sent. Check your connection and try again." : (err as Error).message;
    }
    if (!alive.current) return;
    setSoFar("");
    setError(problem);
    setState("idle");
  }, []);

  useEffect(() => {
    if (state !== "recording") return;
    const from = Date.now();
    const h = setInterval(() => {
      const s = (Date.now() - from) / 1000;
      setSeconds(s);
      if (s >= DICTATE_MAX_S) void finish();
    }, 250);
    return () => clearInterval(h);
  }, [state, finish]);

  const start = async () => {
    setError(null);
    setSeconds(0);
    setSoFar("");
    setState("starting");
    try {
      const r = await startRecording(() => void finish(), { send, onWords: (w) => alive.current && setSoFar(w) });
      if (!alive.current) return r.cancel();
      rec.current = r;
      setState("recording");
    } catch (err) {
      if (!alive.current) return;
      setError(micError((err as Error).name));
      setState("idle");
    }
  };

  const recording = state === "recording";
  return (
    <div className="flex flex-col gap-1.5">
      <Button variant={recording ? "solid" : "outline"} block disabled={state === "starting" || state === "writing"} onClick={recording ? () => void finish() : start}>
        <Icon name={recording ? "stop" : "mic"} size={18} />
        {recording ? (
          <span>
            Stop <span className="ds-num">{clock(seconds)}</span>
          </span>
        ) : state === "writing" ? (
          "Writing it down…"
        ) : (
          "Talk instead"
        )}
      </Button>
      {soFar && state !== "idle" ? <p className="line-clamp-4 text-[14px] leading-snug text-ds-muted">{soFar.length > 220 ? `…${soFar.slice(-220)}` : soFar}</p> : null}
      <p role="status" className={error ? "text-[13px] text-ds-danger" : "sr-only"}>
        {error ?? (recording ? "Recording" : state === "writing" ? "Writing down what you said" : "")}
      </p>
    </div>
  );
}
