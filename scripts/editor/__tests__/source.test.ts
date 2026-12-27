import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Hide } from "../../../packages/media/src/index.js";
import { cropFilter, cutPiece, localSource, parseInfo, pictureFilter, pool, remoteSource, sceneTimes, sh, sourceInfo } from "../source.js";
import { captionWords, clippedWords, falseStarts, formatWords, phrases, type Words } from "../speech.js";

const info = { durationS: 10, width: 1920, height: 1080, hasAudio: true, hdr: false, fullRange: false };

describe("reading a clip", () => {
  it("a link is read with the certificate checked and through the session's proxy; http has neither", () => {
    const s = remoteSource("https://x.example/a", { SSL_CERT_FILE: "/ca.crt", HTTPS_PROXY: "http://p:1" }, (p) => p === "/ca.crt");
    expect(s.pre.join(" ")).toContain("-tls_verify 1 -ca_file /ca.crt -http_proxy http://p:1");
    expect(() => remoteSource("https://x.example/a", {}, () => false)).toThrow(/certificate/);
    expect(remoteSource("http://localhost:1/a", {}, () => false).pre.join(" ")).not.toContain("tls");
  });
  it("knows how a clip is shown: turned phone clips, HDR, sound", () => {
    const v = { codec_type: "video", width: 1920, height: 1080, color_transfer: "arib-std-b67", side_data_list: [{ rotation: -90 }] };
    expect(parseInfo({ format: { duration: "61.5" }, streams: [v, { codec_type: "audio" }] })).toEqual({ durationS: 61.5, width: 1080, height: 1920, hasAudio: true, hdr: true, fullRange: false });
    expect(() => parseInfo({ streams: [{ codec_type: "audio" }] })).toThrow(/no picture/);
  });
  it("a link never shows up in an error", async () => {
    await expect(sh("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", "http://127.0.0.1:9/secret?sig=abc", "-f", "null", "-"])).rejects.toThrow(/^(?!.*sig=).*$/s);
  });
  it("frame times: evenly spread, at most 30; jobs keep their order", async () => {
    expect(sceneTimes(10, 14, 1)).toEqual([10, 11, 12, 13]);
    expect(sceneTimes(0, 3600, 1)).toHaveLength(30);
    expect(await pool([3, 1, 2], 2, async (x) => x * 2)).toEqual([6, 2, 4]);
  });
});

describe("the picture of a cut", () => {
  it("keeps the side the speaker is on, never past the edge, only for wide footage", () => {
    expect(cropFilter(1920, 1080, 0)).toBe("crop=606:1080:0:0");
    expect(cropFilter(1920, 1080, 1)).toBe("crop=606:1080:1314:0");
    expect(cropFilter(1920, 1080, 0.3)).toBe("crop=606:1080:273:0");
    expect(cropFilter(1920, 1080, null)).toBeNull();
    expect(cropFilter(1080, 1920, 0.3)).toBeNull();
  });
  it("nothing to do = no copy; HDR is converted and its light isn't stretched on top", () => {
    expect(pictureFilter(info, { peak: 0.99 })).toBeNull();
    const hdr = pictureFilter({ ...info, hdr: true }, { peak: 0.6, focus: 0.2 })!;
    expect(hdr).toMatch(/^crop=.*zscale.*tonemap/);
    expect(hdr).not.toContain("curves");
  });
});

const HAS_FFMPEG = spawnSync("ffmpeg", ["-version"]).status === 0;
describe.skipIf(!HAS_FFMPEG)("cutting a piece (real ffmpeg)", () => {
  let dir = "";
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "bench-piece-"));
    // Left half red, right half blue, tagged HLG in a second file (in the stream itself: older ffmpeg versions drop the -color_* options here).
    const src = ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=red:s=320x360:r=30:d=4", "-f", "lavfi", "-i", "color=blue:s=320x360:r=30:d=4", "-f", "lavfi", "-i", "sine=d=4", "-filter_complex", "[0][1]hstack[v]", "-map", "[v]", "-map", "2:a", "-c:v", "libx264", "-pix_fmt", "yuv420p"];
    execFileSync("ffmpeg", [...src, join(dir, "wide.mp4")]);
    execFileSync("ffmpeg", [...src, "-x264-params", "colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc", join(dir, "hdr.mp4")]);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const middle = (f: string) => [...execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", f, "-frames:v", "1", "-vf", "scale=1:1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"])];

  it("focus 0 shows the left speaker, focus 1 the right one; the piece is long enough and reused", async () => {
    const src = localSource(join(dir, "wide.mp4"));
    const i = await sourceInfo(src);
    const cut = (focus: number) => cutPiece(src, i, { id: "abcdefgh", inS: 1, outS: 2.5, filter: pictureFilter(i, { peak: 1, focus }), dir });
    const [l, r] = [await cut(0), await cut(1)];
    expect(middle(l)[0]).toBeGreaterThan(200);
    expect(middle(r)[2]).toBeGreaterThan(200);
    const got = await sourceInfo(localSource(l));
    expect(got.durationS).toBeGreaterThanOrEqual(1.5);
    expect(got.hasAudio).toBe(true);
    expect(await cut(0)).toBe(l);
  });
  it("hides a sign: painted over it takes the wall's colour, blurred it can't be read, zoomed past it's gone", async () => {
    const f = join(dir, "sign.mp4");
    // A blue wall with a sign of thin white stripes at the top left (10 to 30 % across, 10 to 20 % down).
    execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=blue:s=360x640:r=30:d=2", "-vf", "drawgrid=x=36:y=64:w=8:h=8:t=2:c=white:enable=1,drawbox=x=0:y=0:w=360:h=64:c=blue:t=fill,drawbox=x=0:y=128:w=360:h=512:c=blue:t=fill,drawbox=x=0:y=0:w=36:h=640:c=blue:t=fill,drawbox=x=108:y=0:w=252:h=640:c=blue:t=fill", "-c:v", "libx264", "-pix_fmt", "yuv420p", f]);
    const src = localSource(f);
    const i = await sourceInfo(src);
    // How much the brightness jumps from one pixel to the next inside a region.
    const edges = (file: string, crop: string) => {
      const b = execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", file, "-frames:v", "1", "-vf", crop, "-f", "rawvideo", "-pix_fmt", "gray", "-"]);
      let n = 0;
      for (let k = 1; k < b.length; k++) n += Math.abs(b[k]! - b[k - 1]!);
      return n / b.length;
    };
    const made = async (hide: Hide) => cutPiece(src, i, { id: "signsign", inS: 0, outS: 1, filter: pictureFilter(i, { peak: 1, hide }), dir });
    const sign = "crop=72:64:36:64";
    expect(edges(f, sign)).toBeGreaterThan(20);
    expect(edges(await made({ paint: [[0.08, 0.08, 0.24, 0.14]] }), sign)).toBeLessThan(2);
    expect(edges(await made({ blur: [[0.08, 0.08, 0.24, 0.14], [0.5, 0.5, 0.1, 0.1]] }), sign)).toBeLessThan(3);
    const closer = await made({ zoom: [0.32, 0.22, 0.65] });
    expect(edges(closer, "null")).toBeLessThan(1);
    expect(await sourceInfo(localSource(closer))).toMatchObject({ width: 234, height: 416 });
    // Right at the edge of the picture there's nothing to fill in from on one side: it still renders.
    await made({ paint: [[0, 0, 0.3, 0.2]], zoom: [0, 0, 1] });
  });
  it("an HDR clip comes out as a normal picture", async () => {
    const src = localSource(join(dir, "hdr.mp4"));
    const i = await sourceInfo(src);
    expect(i.hdr).toBe(true);
    const out = await cutPiece(src, i, { id: "hdrhdrhd", inS: 0, outS: 1, filter: pictureFilter(i, { peak: 1 }), dir });
    expect((await sourceInfo(localSource(out))).hdr).toBe(false);
  });
});

describe("captions from what was heard", () => {
  it("each word at the moment it's heard in the cut video; words cut out are gone", () => {
    const heard: Words = [{ s: 1, e: 9, w: [["So", 1, 1.4], ["um", 4, 4.3], ["listen.", 6.9, 7.5]] }];
    expect(captionWords(heard, [{ inS: 0.5, outS: 3 }, { inS: 7, outS: 9 }])).toEqual([["So", 0.5, 0.9], ["listen.", 2.5, 3]]);
    // Two takes: each cut's words come from its own.
    const chart: Words = [{ s: 0, e: 2, w: [["Here", 1, 1.5]] }];
    const cuts = [{ mediaId: "a", inS: 0, outS: 3 }, { mediaId: "b", inS: 0.5, outS: 2 }, { mediaId: "c", inS: 0, outS: 2 }];
    expect(captionWords(new Map([["a", heard], ["b", chart]]), cuts)).toEqual([["So", 1, 1.4], ["Here", 3.5, 4]]);
  });
});

describe("transcripts", () => {
  const w: Words = [
    { s: 1, e: 2, w: [["Hello", 1, 1.4], ["there", 1.5, 2]] },
    { s: 65, e: 66, w: [["Again", 65, 66]] },
  ]; // prettier-ignore
  it("a chosen part gives each word's time; a whole take reads as lines with pauses", () => {
    expect(formatWords(w)).toEqual(["[1.00-2.00] Hello@1.00 there@1.50", "[65.00-66.00] Again@65.00"]);
    expect(formatWords(w, 1.45, 10)).toEqual(["[1.50-2.00] there@1.50"]);
    expect(phrases(w)).toEqual(["1 (0:01) Hello there", "(63.0 s pause)\n65 (1:05) Again"]);
  });
});

describe("false starts", () => {
  const talk = (...w: Array<[string, number, number]>): Words => [{ s: w[0]![1], e: w[w.length - 1]![2], w }];
  it("he stops and begins the same words again: from the first try to the second", () => {
    const w = talk(["So", 0, 0.2], ["today", 0.2, 0.5], ["I", 0.5, 0.6], ["was", 0.6, 0.9], ["So,", 1.8, 2], ["today", 2, 2.3], ["I", 2.3, 2.4], ["trained.", 2.4, 3]);
    expect(falseStarts(w)).toEqual([{ s: 0, again: 1.8, text: "So today I was" }]);
  });
  it("said twice on purpose (no stop), too few words the same, or long ago: nothing", () => {
    const same = ["what", "a", "privilege"];
    const at = (t: number): Array<[string, number, number]> => same.map((x, i) => [x, t + i * 0.3, t + i * 0.3 + 0.3]);
    expect(falseStarts(talk(...at(0), ...at(1)))).toEqual([]);
    expect(falseStarts(talk(...at(0).slice(0, 2), ...at(2).slice(0, 2)))).toEqual([]);
    expect(falseStarts(talk(...at(0), ...at(20)))).toEqual([]);
  });
  it("three tries give two, each up to the next one", () => {
    const at = (t: number): Array<[string, number, number]> => [["I", t, t + 0.2], ["never", t + 0.2, t + 0.5], ["said", t + 0.5, t + 0.8]];
    expect(falseStarts(talk(...at(0), ...at(2), ...at(4))).map((f) => [f.s, f.again])).toEqual([[0, 2], [2, 4]]);
  });
});

describe("words a cut goes through", () => {
  const words = new Map<string, Words>([["a", [{ s: 1, e: 4, w: [["timing", 1, 1.5], ["matters", 3, 3.6]] }]]]);
  it("names the word at either end; a cut beside it, or within the error of the times, is clean", () => {
    expect(clippedWords(words, [{ mediaId: "a", inS: 1.2, outS: 3.3 }]).map((c) => [c.clip, c.at, c.word])).toEqual([[1, "start", "timing"], [1, "end", "matters"]]);
    expect(clippedWords(words, [{ mediaId: "a", inS: 0.75, outS: 3.57 }])).toEqual([]);
  });
  it("two pieces that run on, only framed differently, clip nothing; a clip without words neither", () => {
    expect(clippedWords(words, [{ mediaId: "a", inS: 0, outS: 1.2 }, { mediaId: "a", inS: 1.2, outS: 2 }])).toEqual([]);
    expect(clippedWords(words, [{ mediaId: "b", inS: 0, outS: 1.2 }])).toEqual([]);
  });
});
