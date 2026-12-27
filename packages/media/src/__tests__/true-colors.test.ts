import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SAMPLE_TRACK } from "@autopilot/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { stripRemux } from "../remux.js";
import { asOrdinary, fieldsOf, judgeColors, rgbOf, type Fields } from "../true-colors.js";
import { HAS_FFMPEG } from "./ffmpeg-available.js";

type Rgb = readonly [number, number, number];
const K = { bt2020nc: [0.2627, 0.0593], bt709: [0.2126, 0.0722] } as const;
/** The numbers a picture is written with. */
const write = (px: readonly Rgb[], matrix: keyof typeof K): Fields => {
  const [kr, kb] = K[matrix];
  const y = px.map(([r, g, b]) => kr * r + (1 - kr - kb) * g + kb * b);
  return { y, cb: px.map((p, i) => (p[2] - y[i]!) / (2 * (1 - kb))), cr: px.map((p, i) => (p[0] - y[i]!) / (2 * (1 - kr))) };
};
/** Skin, shirt, wall, lamp: made-up HLG values from dark to bright. */
const FILM: Rgb[] = Array.from({ length: 120 }, (_, i) => [0.1 + (i % 12) * 0.055, 0.08 + (i % 10) * 0.05, 0.05 + (i % 7) * 0.08] as const);
const HLG = { primaries: "bt2020", transfer: "arib-std-b67" };
const off = (f: Fields, by: number): Fields => ({ ...f, y: f.y.map((v, i) => v + (i % 2 ? by : -by)) });

describe("judgeColors", () => {
  const original = write(FILM, "bt2020nc");
  it("the original's own numbers under any label: the original's label", () => {
    const r = judgeColors([{ original, copy: [off(original, 0.004)] }], HLG, "bt709/iec61966-2-1");
    expect(r.label).toEqual({ ...HLG, matrix: "bt2020nc" });
    expect(r).toMatchObject({ said: "bt709/iec61966-2-1", pictures: 1 });
    expect(r.same!).toBeLessThan(1.5);
    expect(r.converted!).toBeGreaterThan(6);
  });
  it("untouched red, green and blue, written the ordinary way: the original's label with that matrix", () => {
    expect(judgeColors([{ original, copy: [write(FILM, "bt709")] }], HLG, "?").label).toEqual({ ...HLG, matrix: "bt709" });
  });
  it("really converted to ordinary colour: its own label is right", () => {
    const copy = write(asOrdinary(FILM), "bt709");
    const r = judgeColors([{ original, copy: [copy] }], HLG, "bt709/bt709");
    expect(r.label).toBeNull();
    expect(r.converted!).toBeLessThan(1);
    expect(r.same!).toBeGreaterThan(4);
  });
  it("a frame off, or one moment with a fast swing in it, doesn't change the answer", () => {
    const elsewhere = write([...FILM].reverse(), "bt2020nc");
    expect(judgeColors([{ original, copy: [elsewhere, original] }, { original, copy: [elsewhere] }, { original, copy: [original, elsewhere] }], HLG, "?").label).toEqual({ ...HLG, matrix: "bt2020nc" });
  });
  it("the other kind of HDR: the original's own numbers get its label too", () => {
    const pq = { primaries: "bt2020", transfer: "smpte2084" };
    expect(judgeColors([{ original, copy: [original] }], pq, "?")).toMatchObject({ label: pq, converted: null });
    expect(judgeColors([{ original, copy: [write(asOrdinary(FILM), "bt709")] }], pq, "?").label).toBeNull();
  });
  it("nothing to compare: it's taken at its word, and it shows that nothing was compared", () => {
    const none = { label: null, said: "?", same: null, converted: null, pictures: 0 };
    expect(judgeColors([], HLG, "?")).toEqual(none);
    expect(judgeColors([{ original, copy: [] }], HLG, "?")).toEqual(none);
  });
});

describe("fieldsOf", () => {
  it("reads the planes: black, white, and grey without a colour", () => {
    const raw = Buffer.alloc(12);
    [16, 235, 128, 128, 128, 240].forEach((v, i) => raw.writeUInt16LE(v * 256, i * 2)); // two pixels: y y, cb cb, cr cr
    expect(fieldsOf(raw)).toEqual({ y: [0, 1], cb: [0, 0], cr: [0, 0.5] });
    expect(rgbOf({ y: [0.5], cb: [0], cr: [0] }, "bt709")[0]!.map((x) => Math.round(x * 100))).toEqual([50, 50, 50]);
  });
});

const encoders = HAS_FFMPEG ? spawnSync("ffmpeg", ["-hide_banner", "-encoders"]).stdout.toString() : "";
describe.skipIf(!/libx265/.test(encoders))("a file as the phone sends it (real ffmpeg)", () => {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-colors-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const ff = (...args: string[]) => {
    const r = spawnSync("ffmpeg", ["-v", "error", "-y", ...args]);
    if (r.status !== 0) throw new Error(r.stderr.toString());
  };
  const film = ["-f", "lavfi", "-i", "testsrc2=s=640x360:r=30:d=2"];
  const ORDINARY = "setparams=color_primaries=bt709:color_trc=iec61966-2-1:colorspace=bt709:range=tv";
  const quick = ["-c:v", "libx265", "-preset", "ultrafast", "-tag:v", "hvc1", "-x265-params"];
  /** The copy with three pictures of the original in a second track. */
  const send = (name: string, copy: string, samples = join(dir, "samples.mp4"), language = SAMPLE_TRACK) => {
    const out = join(dir, name);
    ff("-i", copy, "-i", samples, "-map", "0:v", "-map", "1:v", "-c", "copy", "-metadata:s:v:1", `language=${language}`, "-disposition:v:1", "0", out);
    return out;
  };
  const labelOf = (file: string) => {
    const at = (what: string) => spawnSync("ffprobe", ["-v", "error", "-select_streams", "v", "-read_intervals", "%+0.02", "-show_entries", `${what}=color_primaries,color_transfer`, "-of", "json", file]).stdout.toString();
    const streams = JSON.parse(at("stream")).streams as Array<Record<string, string>>;
    const frame = (JSON.parse(at("frame")).frames as Array<Record<string, string>>)[0]!;
    return { streams: streams.length, file: `${streams[0]!.color_primaries}/${streams[0]!.color_transfer}`, picture: `${frame.color_primaries}/${frame.color_transfer}` };
  };

  beforeAll(() => {
    ff(...film, "-vf", "select='eq(n,0)+eq(n,18)+eq(n,42)',format=yuv420p10le,setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc:range=tv", "-fps_mode", "passthrough", ...quick, "log-level=none:keyint=1:colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc:range=limited", join(dir, "samples.mp4"));
    ff(...film, "-vf", `scale=320:180,format=yuv420p,${ORDINARY}`, ...quick, "log-level=none:colorprim=bt709:transfer=iec61966-2-1:colormatrix=bt709:range=limited", join(dir, "untouched.mp4"));
    ff(...film, "-vf", `scale=320:180:out_range=pc,format=yuv420p,${ORDINARY.replace("range=tv", "range=pc")}`, ...quick, "log-level=none:colorprim=bt709:transfer=iec61966-2-1:colormatrix=bt709:range=full", join(dir, "untouched-full.mp4"));
    ff(...film, "-vf", `scale=320:180,format=yuv420p,${ORDINARY}`, "-c:v", "libx264", "-preset", "ultrafast", join(dir, "untouched-h264.mp4"));
    ff(...film, "-vf", `scale=320:180,format=yuv420p,lutyuv=y='16+219*pow(max(val-16,0)/219,0.6)',${ORDINARY}`, ...quick, "log-level=none:colorprim=bt709:transfer=iec61966-2-1:colormatrix=bt709:range=limited", join(dir, "converted.mp4"));
  }, 60_000);

  it.each(["untouched.mp4", "untouched-full.mp4", "untouched-h264.mp4"])("%s, labelled ordinary: comes out with the original's label, and without the extra track", async (copy) => {
    const input = send(`sent-${copy}`, join(dir, copy));
    expect(labelOf(input)).toMatchObject({ streams: 2, file: "bt709/iec61966-2-1" });
    const out = join(dir, `clean-${copy}`);
    const r = await stripRemux(input, out);
    expect(r.colors).toMatchObject({ label: { primaries: "bt2020", transfer: "arib-std-b67" }, said: "bt709/iec61966-2-1", pictures: 3 });
    expect(labelOf(out)).toEqual({ streams: 1, file: "bt2020/arib-std-b67", picture: "bt2020/arib-std-b67" });
  }, 60_000);

  it("really converted: keeps its own label", async () => {
    const out = join(dir, "clean-converted.mp4");
    const r = await stripRemux(send("sent-converted.mp4", join(dir, "converted.mp4")), out);
    expect(r.colors).toMatchObject({ label: null, pictures: 3 });
    expect(labelOf(out)).toEqual({ streams: 1, file: "bt709/iec61966-2-1", picture: "bt709/iec61966-2-1" });
  }, 60_000);

  it("any other video, or another kind of second track, is taken at its word", async () => {
    const out = join(dir, "taken-at-its-word.mp4");
    const found = async (file: string) => {
      rmSync(out, { force: true });
      return (await stripRemux(file, out)).colors;
    };
    expect(await found(join(dir, "untouched.mp4"))).toBeNull();
    expect(labelOf(out)).toEqual({ streams: 1, file: "bt709/iec61966-2-1", picture: "bt709/iec61966-2-1" });
    expect(await found(send("other-track.mp4", join(dir, "untouched.mp4"), join(dir, "samples.mp4"), "eng"))).toBeNull();
    expect(await found(send("long-track.mp4", join(dir, "untouched.mp4"), join(dir, "converted.mp4")))).toBeNull();
  }, 60_000);
});
