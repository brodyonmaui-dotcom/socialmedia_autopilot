/**
 * Writes the words down while he's still talking: the microphone's samples, cut at pauses, each piece sent as soon as it's
 * done. An extra on top of the normal recording (record.ts): whatever goes wrong here, that one is still whole.
 */
import { DICTATE_RATE, encodeWav, PauseCutter } from "./wav.js";

export interface Live {
  /** Sends the last piece and gives all the words; null = something is missing, so use the whole recording. */
  finish(): Promise<string | null>;
  cancel(): void;
}

const TAP = `registerProcessor("tap", class extends AudioWorkletProcessor { process(i) { if (i[0][0]) this.port.postMessage(i[0][0].slice()); return true; } });`;

/** To 16 kHz, by the browser itself. */
async function toWav(samples: Float32Array, rate: number): Promise<ArrayBuffer> {
  if (rate === DICTATE_RATE) return encodeWav(samples);
  const off = new OfflineAudioContext(1, Math.max(1, Math.round((samples.length * DICTATE_RATE) / rate)), DICTATE_RATE);
  const buf = off.createBuffer(1, samples.length, rate);
  buf.getChannelData(0).set(samples);
  const src = off.createBufferSource();
  src.buffer = buf;
  src.connect(off.destination);
  src.start();
  return encodeWav((await off.startRendering()).getChannelData(0));
}

/** `ctx` must be made in the tap itself (phones only start sound from a tap). Throws when the browser can't. */
export async function listenLive(ctx: AudioContext, stream: MediaStream, o: { send: (wav: ArrayBuffer) => Promise<string>; onWords: (soFar: string) => void }): Promise<Live> {
  const url = URL.createObjectURL(new Blob([TAP], { type: "text/javascript" }));
  try {
    await ctx.audioWorklet.addModule(url);
  } finally {
    URL.revokeObjectURL(url);
  }
  const cutter = new PauseCutter(ctx.sampleRate);
  const words: string[] = [];
  let heard = 0;
  let failed = false;
  let over = false;
  let queue: Promise<void> = Promise.resolve();
  const add = (piece: Float32Array) => {
    if (piece.length < ctx.sampleRate / 5) return;
    queue = queue.then(async () => {
      if (failed || over) return;
      try {
        const text = (await o.send(await toWav(piece, ctx.sampleRate))).trim();
        if (text) words.push(text);
        if (!over) o.onWords(words.join(" "));
      } catch {
        failed = true;
      }
    });
  };
  const src = ctx.createMediaStreamSource(stream);
  const tap = new AudioWorkletNode(ctx, "tap");
  const mute = ctx.createGain(); // some browsers only run what leads to the speaker
  mute.gain.value = 0;
  src.connect(tap).connect(mute).connect(ctx.destination);
  const from = performance.now();
  tap.port.onmessage = (e: MessageEvent<Float32Array>) => {
    heard += e.data.length;
    const piece = cutter.push(e.data);
    if (piece) add(piece);
  };
  if (ctx.state !== "running") await ctx.resume();
  const close = () => {
    tap.port.onmessage = null;
    src.disconnect();
    void ctx.close().catch(() => {});
  };
  return {
    async finish() {
      const talked = (performance.now() - from) / 1000;
      const rate = ctx.sampleRate;
      close();
      add(cutter.rest());
      await queue;
      over = true;
      // Lost samples (the phone paused us, a call came in) = words missing.
      return failed || heard / rate < talked - 1 ? null : words.join(" ");
    },
    cancel() {
      over = true;
      close();
    },
  };
}
