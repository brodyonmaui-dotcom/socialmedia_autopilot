/** Records the microphone in the browser and returns a WAV the server can read. Works in the installed iPhone app. */
import { listenLive, type Live } from "./live.js";
import { DICTATE_RATE, encodeWav, mixDown } from "./wav.js";

export interface Recording {
  /** Ends it. `words`: written down along the way (null: not possible, use `wav`); `wav`: the whole sound. */
  stop(): Promise<{ words: string | null; wav: () => Promise<ArrayBuffer> }>;
  /** Ends it and throws the sound away. */
  cancel(): void;
}

/** Plain words for whatever stopped the microphone from starting. */
export function micError(name: string): string {
  if (name === "NotAllowedError" || name === "SecurityError") return "The microphone is blocked for this app. Allow it when your phone asks, or in its settings, then try again.";
  if (name === "NotFoundError") return "No microphone was found.";
  return "The microphone didn't start. Close other apps that use it and try again.";
}

const liveContext = (): AudioContext | null => {
  try {
    return new AudioContext();
  } catch {
    return null;
  }
};

/** The live part starts within 1.5 s or not at all (`drop`); the normal recording never waits for it. */
const soon = (p: Promise<Live>, drop: () => void): Promise<Live | null> =>
  Promise.race([p, new Promise<never>((_, no) => setTimeout(no, 1500))]).catch(() => {
    drop();
    void p.then((l) => l.cancel()).catch(() => {});
    return null;
  });

/** `onEnded`: the phone took the microphone away (a call, another app). `live`: write the words down while he talks. */
export async function startRecording(onEnded: () => void, onLive: { send: (wav: ArrayBuffer) => Promise<string>; onWords: (soFar: string) => void }): Promise<Recording> {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") throw new DOMException("no recorder", "NotSupportedError");
  const ctx = liveContext(); // before the first wait: it has to be in the tap
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch (err) {
    void ctx?.close().catch(() => {});
    throw err;
  }
  const release = () => stream.getTracks().forEach((t) => t.stop());
  try {
    const rec = new MediaRecorder(stream);
    const chunks: Blob[] = [];
    rec.ondataavailable = (e) => void (e.data.size && chunks.push(e.data));
    const ended = new Promise<void>((resolve) => rec.addEventListener("stop", () => resolve(), { once: true }));
    stream.getTracks().forEach((t) => t.addEventListener("ended", onEnded, { once: true }));
    rec.start(1000);
    const live = ctx ? await soon(listenLive(ctx, stream, onLive), () => void ctx.close().catch(() => {})) : null;
    return {
      async stop() {
        const words = live ? live.finish().catch(() => null) : null;
        if (rec.state !== "inactive") rec.stop();
        await ended;
        release();
        return {
          words: await words,
          wav: async () => {
            const sound = await new Blob(chunks, { type: rec.mimeType }).arrayBuffer();
            // Decoding in a 16 kHz context resamples on the way.
            const decoded = await new OfflineAudioContext(1, 1, DICTATE_RATE).decodeAudioData(sound);
            return encodeWav(mixDown(Array.from({ length: decoded.numberOfChannels }, (_, i) => decoded.getChannelData(i))));
          },
        };
      },
      cancel() {
        live?.cancel();
        if (rec.state !== "inactive") rec.stop();
        release();
      },
    };
  } catch (err) {
    release();
    throw err;
  }
}
