/**
 * Runs off the page's own thread: reads the picked video, writes a 1080p copy to the browser's private disk space (in
 * memory only where there is none) and says how far it is. The phone's video chip does the work (WebCodecs). The copy is
 * then compared with the original, picture by picture, before it's called done.
 * The file's own tags, the place it was filmed included, stay behind; only the time it was filmed goes along.
 */
import {
  BlobSource,
  Conversion,
  EncodedAudioPacketSource,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  MP4,
  Mp4OutputFormat,
  Output,
  QTFF,
  Quality,
  StreamTarget,
  VideoSample,
  VideoSampleSink,
  VideoSampleSource,
  type EncodedPacket,
  type InputVideoTrack,
  type StreamTargetChunk,
  type VideoCodec,
} from "mediabunny";
import type { MediaRole, VideoType } from "@autopilot/core";
import { SAMPLE_TRACK } from "@autopilot/core/src/upload-limits.js";
import { apartOf, colorTagsMatch, HEVC_SHARE, LOOK_SIDE, middleOf, shrinkPlan, type ColorTags, type CopyFacts, type Look, type ShrinkPlan, type VideoFacts } from "./plan.js";

export interface ShrinkAsk {
  file: File;
  role: MediaRole;
  videoType: VideoType | null;
  /** The copy's name in the private disk space. */
  to: string;
}
export type ShrinkSays =
  | { kind: "plan"; plan: ShrinkPlan; facts: VideoFacts | null }
  | { kind: "progress"; progress: number }
  /** `copy` = the video itself when it isn't on disk. */
  | { kind: "done"; after: CopyFacts; look: Look; codec: string; copy: Blob | null }
  | { kind: "error"; name: string; message: string };

type Go = Extract<ShrinkPlan, { go: true }>;
const ctx = self as unknown as { onmessage: ((e: MessageEvent<ShrinkAsk>) => void) | null; postMessage(m: ShrinkSays): void };

const open = (file: Blob) => new Input({ source: new BlobSource(file), formats: [MP4, QTFF] });
const tagsOf = (c: VideoColorSpaceInit | null | undefined): ColorTags => ({ primaries: c?.primaries ?? null, transfer: c?.transfer ?? null });

async function factsOf(input: Input, size: number): Promise<VideoFacts | null> {
  const v = await input.getPrimaryVideoTrack();
  if (!v) return null;
  const sounds = await input.getAudioTracks();
  const a = await input.getPrimaryAudioTrack();
  const [width, height, turn, durationS, stats, codec, hdr, color, canDecode, sound] = await Promise.all([
    v.getDisplayWidth(),
    v.getDisplayHeight(),
    v.getRotation(),
    v.computeDuration(),
    v.computePacketStats(120),
    v.getCodec(),
    v.hasHighDynamicRange(),
    v.getColorSpace(),
    v.canDecode(),
    a?.getCodec() ?? null,
  ]);
  return { size, durationS, width, height, turn, fps: stats.averagePacketRate, codec, hdr, color: tagsOf(color), canDecode, hasAudio: sounds.length > 0, audioCopies: sound === "aac" };
}

// ---- where the copy is written ----------------------------------------------------------------------------------

interface SyncHandle {
  write(data: Uint8Array, o: { at: number }): number;
  truncate(n: number): void;
  flush(): void;
  close(): void;
}
interface Paper {
  write(data: Uint8Array, at: number): void;
  finish(): Promise<Blob>;
  close(): void;
  onDisk: boolean;
}

async function onDisk(name: string): Promise<Paper> {
  const dir = await navigator.storage.getDirectory();
  const handle = await dir.getFileHandle(name, { create: true });
  const disk = await (handle as unknown as { createSyncAccessHandle(): Promise<SyncHandle> }).createSyncAccessHandle();
  let isOpen = true;
  const close = () => {
    if (isOpen) disk.close();
    isOpen = false;
  };
  disk.truncate(0);
  return {
    onDisk: true,
    close,
    write: (data, at) => {
      if (disk.write(data, { at }) !== data.byteLength) throw new Error("disk full");
    },
    finish: () => {
      disk.flush();
      close();
      return handle.getFile();
    },
  };
}

/** A private window has no disk space of its own: the copy is kept in pieces the browser looks after. */
function inMemory(): Paper {
  let head: Uint8Array<ArrayBuffer> | null = null;
  const rest: Blob[] = [];
  let size = 0;
  return {
    onDisk: false,
    close: () => {},
    write: (data, at) => {
      if (head && at + data.byteLength <= head.byteLength) return head.set(data, at); // the length at the front, known at the end
      if (at !== size) throw new Error("out of order");
      if (head) rest.push(new Blob([data.slice()]));
      else head = data.slice();
      size += data.byteLength;
    },
    finish: async () => new Blob(head ? [head, ...rest] : [], { type: "video/mp4" }),
  };
}

const outputTo = (paper: Paper): Output =>
  new Output({
    format: new Mp4OutputFormat({ fastStart: false }),
    target: new StreamTarget(new WritableStream<StreamTargetChunk>({ write: (c) => paper.write(c.data, c.position) }), { chunked: true, chunkSize: 4 * 1024 * 1024 }),
  });

// ---- making it --------------------------------------------------------------------------------------------------

type Report = (progress: number) => void;
interface Made {
  codec: string;
  /** Untouched pictures of the original in it. */
  samples: number;
}

/** Every picture drawn smaller and turned upright, then encoded. */
async function drawn(input: Input, plan: Go, paper: Paper, report: Report): Promise<Made> {
  const { creationTime } = await input.getMetadataTags();
  const conversion = await Conversion.init({
    input,
    output: outputTo(paper),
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
  conversion.onProgress = report;
  await conversion.execute();
  return { codec: "avc", samples: 0 };
}

/** 10 bits as filmed, else 8. */
const HDR_CODECS: ReadonlyArray<{ codec: VideoCodec; full: string }> = [
  { codec: "hevc", full: "hvc1.2.4.L123.B0" },
  { codec: "hevc", full: "hvc1.1.6.L123.B0" },
  { codec: "avc", full: "avc1.64002a" },
];

/** Where in the video the copy is held against the original, here and on the server. */
const LOOK_AT = [0.2, 0.5, 0.8];

/**
 * A few of the original's own pictures, as the camera wrote them (about half a MB each), go along in a second track. An
 * iPhone calls whatever its encoder makes ordinary colour; with these the server sees which colours the copy really
 * holds, and labels it right (packages/media true-colors.ts).
 */
async function samplesOf(video: InputVideoTrack, from: number, durationS: number): Promise<EncodedPacket[]> {
  const sink = new EncodedPacketSink(video);
  const found: EncodedPacket[] = [];
  for (const share of LOOK_AT) {
    const p = await sink.getKeyPacket(from + durationS * share);
    if (p && p.timestamp > (found.at(-1)?.timestamp ?? -Infinity)) found.push(p); // a short video has fewer
  }
  return found.map((p) => p.clone({ timestamp: Math.max(0, p.timestamp - from) }));
}

/**
 * The pictures go from the decoder to the encoder untouched; the encoder was asked for a smaller size and scales them
 * itself, as calls in the browser have always done it. No canvas, so HDR colours stay what the camera wrote.
 */
async function straight(input: Input, plan: Go, paper: Paper, report: Report, use: (typeof HDR_CODECS)[number]): Promise<Made> {
  const video = (await input.getPrimaryVideoTrack())!;
  const sound = await input.getPrimaryAudioTrack();
  const turn = await video.getRotation();
  const [across, down] = turn % 180 ? [plan.height, plan.width] : [plan.width, plan.height];
  const from = await startOf(input);
  const durationS = await video.computeDuration();
  const color = await video.getColorSpace();
  const output = outputTo(paper);
  const pictures = new VideoSampleSource({
    codec: use.codec,
    fullCodecString: use.full,
    quality: new Quality({ bitrate: use.codec === "hevc" ? plan.bitrate : Math.round(plan.bitrate / HEVC_SHARE) }),
    keyFrameInterval: 2,
    ...(plan.fps ? { transform: { frameRate: plan.fps } } : {}),
    onEncoderConfig: (c) => {
      c.width = across;
      c.height = down;
      delete c.displayWidth;
      delete c.displayHeight;
    },
    onEncodedPacket: (_packet, meta) => {
      if (meta?.decoderConfig && !meta.decoderConfig.colorSpace?.transfer) meta.decoderConfig.colorSpace = color;
    },
  });
  output.addVideoTrack(pictures, { rotation: turn, ...(plan.fps ? { frameRate: plan.fps } : {}) });

  const words = sound ? new EncodedAudioPacketSource("aac") : null;
  if (words) output.addAudioTrack(words);
  const samples = await samplesOf(video, from, durationS).catch(() => []);
  const alongside = samples.length ? new EncodedVideoPacketSource((await video.getCodec())!) : null;
  if (alongside) output.addVideoTrack(alongside, { rotation: turn, languageCode: SAMPLE_TRACK, disposition: { default: false } });
  const { creationTime } = await input.getMetadataTags();
  if (creationTime) output.setMetadataTags({ creationTime });
  await output.start();
  const asFilmed = { decoderConfig: (await video.getDecoderConfig()) ?? undefined };
  for (const p of samples) await alongside!.add(p, asFilmed);
  alongside?.close(); // a track that's open and empty would hold back the others

  const packets = sound ? new EncodedPacketSink(sound).packets() : null;
  const about = sound ? { decoderConfig: (await sound.getDecoderConfig()) ?? undefined } : undefined;
  let next = await packets?.next();
  /** The sound runs a second ahead of the picture, so a player never has to look for it. */
  const soundUpTo = async (t: number) => {
    while (packets && words && next && !next.done && next.value.timestamp - from <= t) {
      const p = next.value;
      if (p.timestamp + p.duration > from) await words.add(p.clone({ timestamp: Math.max(0, p.timestamp - from) }), about as EncodedAudioChunkMetadata);
      next = await packets.next();
    }
  };
  for await (const s of new VideoSampleSink(video).samples(from)) {
    const at = Math.max(0, s.timestamp - from);
    s.setTimestamp(at);
    await soundUpTo(at + 1);
    await pictures.add(s);
    s.close();
    report(durationS > 0 ? Math.min(1, at / durationS) : 0);
  }
  pictures.close();
  await soundUpTo(Infinity);
  words?.close();
  await output.finalize();
  return { codec: use.full, samples: samples.length };
}

/** A trimmed video can start before its own zero: what lies before isn't shown. */
async function startOf(input: Input): Promise<number> {
  const tracks = [await input.getPrimaryVideoTrack(), await input.getPrimaryAudioTrack()].filter((t) => t !== null);
  return Math.max(0, await input.getFirstTimestamp(tracks));
}

// ---- looking at it ----------------------------------------------------------------------------------------------

function pictureOf(s: VideoSample): Uint8ClampedArray {
  const canvas = new OffscreenCanvas(LOOK_SIDE, LOOK_SIDE);
  const c = canvas.getContext("2d", { willReadFrequently: true })!;
  s.draw(c, 0, 0, LOOK_SIDE, LOOK_SIDE);
  return c.getImageData(0, 0, LOOK_SIDE, LOOK_SIDE).data;
}

/** One key picture of the copy, decoded without being told its colours, so it says itself what it is. */
async function keyPicture(track: InputVideoTrack, at: number, told: boolean): Promise<{ sample: VideoSample; at: number; tags: ColorTags } | null> {
  const packet = await new EncodedPacketSink(track).getKeyPacket(at);
  const config = await track.getDecoderConfig();
  if (!packet || !config) return null;
  const got: VideoFrame[] = [];
  const decoder = new VideoDecoder({ output: (f) => void got.push(f), error: () => {} });
  decoder.configure(told ? config : { ...config, colorSpace: undefined });
  decoder.decode(packet.toEncodedVideoChunk());
  await decoder.flush();
  decoder.close();
  got.slice(1).forEach((f) => f.close());
  const frame = got[0];
  return frame ? { sample: new VideoSample(frame, { rotation: await track.getRotation() }), at: packet.timestamp, tags: tagsOf(frame.colorSpace) } : null;
}

/** How this browser holds a picture, for the upload diary. */
const heldAs = (s: VideoSample): string => [s.format, s.colorSpace.primaries, s.colorSpace.transfer, s.colorSpace.matrix, s.colorSpace.fullRange ? "full" : "video"].map((x) => x ?? "?").join(" ");

/** The same few moments of the original and the copy, drawn the same way. */
async function compare(original: Input, copy: Input, facts: VideoFacts): Promise<Omit<Look, "samples">> {
  const a = (await original.getPrimaryVideoTrack())!;
  const b = (await copy.getPrimaryVideoTrack())!;
  const from = await startOf(original);
  const source = new VideoSampleSink(a);
  const apart: Array<number | null> = [];
  let tags: Look["tags"] = "none";
  let seen: Look["seen"];
  for (const share of LOOK_AT) {
    let small = await keyPicture(b, facts.durationS * share, false);
    if (!small) continue;
    tags = colorTagsMatch(facts.color, small.tags);
    if (tags === "none") {
      small.sample.close();
      small = await keyPicture(b, facts.durationS * share, true);
    }
    const big = small && (await source.getSample(small.at + from));
    if (small && big) seen = { original: heldAs(big), copy: heldAs(small.sample) };
    if (small && big) apart.push(apartOf(pictureOf(big), pictureOf(small.sample)));
    big?.close();
    small?.sample.close();
  }
  return { tags, apart: middleOf(apart), ...(seen ? { seen } : {}) };
}

// ---- all of it --------------------------------------------------------------------------------------------------

/** An encoder that turns the job down does so at once; later on it's the phone that went away. */
const TURNED_DOWN = 0.02;

async function shrink({ file, role, videoType, to }: ShrinkAsk): Promise<void> {
  const input = open(file);
  const facts = await factsOf(input, file.size);
  const plan: ShrinkPlan = facts ? shrinkPlan(facts, role, videoType) : { go: false, why: "unreadable" };
  ctx.postMessage({ kind: "plan", plan, facts });
  if (!plan.go || !facts) return;
  let said = 0;
  let reached = 0;
  const report: Report = (progress) => {
    reached = progress;
    const now = Date.now();
    if (now - said < 250) return;
    said = now;
    ctx.postMessage({ kind: "progress", progress });
  };
  const make = async (run: (paper: Paper) => Promise<Made>) => {
    const paper = await onDisk(to).catch(() => inMemory());
    try {
      const done = await run(paper);
      return { ...done, copy: await paper.finish(), onDisk: paper.onDisk };
    } finally {
      paper.close();
    }
  };
  const straightWith = async (left: typeof HDR_CODECS): Promise<Awaited<ReturnType<typeof make>>> => {
    const [use, ...others] = left;
    if (!use) throw new Error("no encoder for it");
    const { supported } = await VideoEncoder.isConfigSupported({ codec: use.full, width: 1920, height: 1080, bitrate: plan.bitrate, framerate: plan.fps ?? 30 }).catch(() => ({ supported: false }));
    if (!supported) return straightWith(others);
    try {
      return await make((paper) => straight(input, plan, paper, report, use));
    } catch (err) {
      if (reached > TURNED_DOWN || !others.length) throw err;
      return straightWith(others);
    }
  };
  const made = plan.way === "straight" ? await straightWith(HDR_CODECS) : await make((paper) => drawn(input, plan, paper, report));
  const check = open(made.copy);
  const after = await factsOf(check, made.copy.size);
  if (!after) throw new Error("unreadable copy");
  const look: Look = { ...(await compare(input, check, facts)), samples: made.samples };
  check.dispose();
  input.dispose();
  ctx.postMessage({ kind: "done", after, look, codec: made.codec, copy: made.onDisk ? null : made.copy });
}

ctx.onmessage = (e) => {
  shrink(e.data).catch((err: unknown) => ctx.postMessage({ kind: "error", name: err instanceof Error ? err.name : "error", message: String((err as Error)?.message ?? err).slice(0, 200) }));
};
