/**
 * Runs off the page's own thread: reads the picked video, writes a 1080p copy to the browser's private disk space (never
 * to memory, so a long take can't kill the page) and says how far it is. The phone's video chip does the work (WebCodecs).
 * The file's own tags, the place it was filmed included, stay behind; only the time it was filmed goes along.
 */
import { BlobSource, Conversion, Input, MP4, Mp4OutputFormat, Output, QTFF, Quality, StreamTarget, type StreamTargetChunk } from "mediabunny";
import type { MediaRole } from "@autopilot/core";
import { shrinkPlan, type ShrinkPlan, type VideoFacts } from "./plan.js";

export interface ShrinkAsk {
  file: File;
  role: MediaRole;
  /** The copy's name in the private disk space. */
  to: string;
}
export type ShrinkSays =
  | { kind: "plan"; plan: ShrinkPlan; facts: VideoFacts | null }
  | { kind: "progress"; progress: number }
  | { kind: "done"; after: { durationS: number; width: number; height: number; hasAudio: boolean; size: number } }
  | { kind: "error"; name: string };

interface SyncHandle {
  write(data: Uint8Array, o: { at: number }): number;
  truncate(n: number): void;
  flush(): void;
  getSize(): number;
  close(): void;
}
const ctx = self as unknown as { onmessage: ((e: MessageEvent<ShrinkAsk>) => void) | null; postMessage(m: ShrinkSays): void };

const open = (file: Blob) => new Input({ source: new BlobSource(file), formats: [MP4, QTFF] });

async function factsOf(input: Input, size: number): Promise<VideoFacts | null> {
  const v = await input.getPrimaryVideoTrack();
  if (!v) return null;
  const sounds = await input.getAudioTracks();
  const a = await input.getPrimaryAudioTrack();
  const [width, height, durationS, stats, hdr, canDecode, sound] = await Promise.all([
    v.getDisplayWidth(),
    v.getDisplayHeight(),
    v.computeDuration(),
    v.computePacketStats(120),
    v.hasHighDynamicRange(),
    v.canDecode(),
    a?.getCodec() ?? null,
  ]);
  return { size, durationS, width, height, fps: stats.averagePacketRate, hdr, canDecode, hasAudio: sounds.length > 0, audioCopies: sound === "aac" };
}

async function shrink({ file, role, to }: ShrinkAsk): Promise<void> {
  const input = open(file);
  const facts = await factsOf(input, file.size);
  const plan: ShrinkPlan = facts ? shrinkPlan(facts, role) : { go: false, why: "unreadable" };
  ctx.postMessage({ kind: "plan", plan, facts });
  if (!plan.go || !facts) return;
  const dir = await navigator.storage.getDirectory();
  const handle = await dir.getFileHandle(to, { create: true });
  const disk = await (handle as unknown as { createSyncAccessHandle(): Promise<SyncHandle> }).createSyncAccessHandle();
  try {
    disk.truncate(0);
    const target = new StreamTarget(
      new WritableStream<StreamTargetChunk>({
        write: (c) => {
          if (disk.write(c.data, { at: c.position }) !== c.data.byteLength) throw new Error("disk full");
        },
      }),
      { chunked: true, chunkSize: 4 * 1024 * 1024 },
    );
    const { creationTime } = await input.getMetadataTags();
    const conversion = await Conversion.init({
      input,
      output: new Output({ format: new Mp4OutputFormat({ fastStart: false }), target }),
      tracks: "primary",
      video: {
        width: plan.width,
        height: plan.height,
        fit: "contain",
        codec: "avc",
        quality: new Quality({ bitrate: plan.bitrate }),
        keyFrameInterval: 2,
        allowTransformationMetadata: false,
        forceTranscode: true,
        ...(plan.fps ? { frameRate: plan.fps } : {}),
      },
      tags: { creationTime: creationTime ?? null },
      showWarnings: false,
    });
    if (!conversion.isValid) throw new Error("can't convert");
    let said = 0;
    conversion.onProgress = (progress) => {
      const now = Date.now();
      if (now - said < 250) return;
      said = now;
      ctx.postMessage({ kind: "progress", progress });
    };
    await conversion.execute();
    disk.flush();
  } finally {
    disk.close();
    input.dispose();
  }
  const copy = await handle.getFile();
  const check = open(copy);
  const after = await factsOf(check, copy.size);
  check.dispose();
  if (!after) throw new Error("unreadable copy");
  ctx.postMessage({ kind: "done", after });
}

ctx.onmessage = (e) => {
  shrink(e.data).catch((err: unknown) => ctx.postMessage({ kind: "error", name: err instanceof Error ? err.name : "error" }));
};
