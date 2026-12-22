/** Records the microphone in the browser and returns a WAV the server can read. Works in the installed iPhone app. */
import { DICTATE_RATE, encodeWav, mixDown } from "./wav.js";

export interface Recording {
  /** Ends it and gives the sound. */
  stop(): Promise<ArrayBuffer>;
  /** Ends it and throws the sound away. */
  cancel(): void;
}

/** Plain words for whatever stopped the microphone from starting. */
export function micError(name: string): string {
  if (name === "NotAllowedError" || name === "SecurityError") return "The microphone is blocked for this app. Allow it when your phone asks, or in its settings, then try again.";
  if (name === "NotFoundError") return "No microphone was found.";
  return "The microphone didn't start. Close other apps that use it and try again.";
}

/** `onEnded`: the phone took the microphone away (a call, another app). */
export async function startRecording(onEnded: () => void): Promise<Recording> {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") throw new DOMException("no recorder", "NotSupportedError");
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  const release = () => stream.getTracks().forEach((t) => t.stop());
  try {
    const rec = new MediaRecorder(stream);
    const chunks: Blob[] = [];
    rec.ondataavailable = (e) => void (e.data.size && chunks.push(e.data));
    const ended = new Promise<void>((resolve) => rec.addEventListener("stop", () => resolve(), { once: true }));
    stream.getTracks().forEach((t) => t.addEventListener("ended", onEnded, { once: true }));
    rec.start(1000);
    return {
      async stop() {
        if (rec.state !== "inactive") rec.stop();
        await ended;
        release();
        const sound = await new Blob(chunks, { type: rec.mimeType }).arrayBuffer();
        // Decoding in a 16 kHz context resamples on the way.
        const decoded = await new OfflineAudioContext(1, 1, DICTATE_RATE).decodeAudioData(sound);
        return encodeWav(mixDown(Array.from({ length: decoded.numberOfChannels }, (_, i) => decoded.getChannelData(i))));
      },
      cancel() {
        if (rec.state !== "inactive") rec.stop();
        release();
      },
    };
  } catch (err) {
    release();
    throw err;
  }
}
