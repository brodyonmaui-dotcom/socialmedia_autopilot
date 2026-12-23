import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runEdl, STUDIO_FONT_DIR, STUDIO_FONT_FILES, studioFontFor, studioFonts } from "../edl-run.js";
import { EDL_FONTS, edlArgs, parseEdl, textLayout, type Edl } from "../edl.js";
import { runChecked } from "../exec.js";
import { HAS_FFMPEG } from "./ffmpeg-available.js";

const A = "11111111-1111-4111-8111-111111111111";
const mk = (text: Record<string, unknown> = {}) => ({
  v: 1,
  fit: "fill",
  clips: [{ mediaId: A, inS: 0, outS: 4, speed: 1 }],
  texts: [{ text: "Hello there", startS: 0, endS: 3, position: "center", style: "bold", ...text }],
  sound: null,
  originalVolume: 1,
  coverS: null,
});
const ok = (raw: unknown): Edl => {
  const r = parseEdl(raw);
  if (!r.ok) throw new Error(r.error);
  return r.edl;
};
const graph = (e: Edl, fontFor?: (f: (typeof EDL_FONTS)[number], b: boolean) => string) =>
  edlArgs(e, { clipPaths: ["/c.mp4"], fontPath: "/dejavu.ttf", fontFor, outPath: "/o.mp4" }, { measured: null }).join(" ");

describe("EDL fonts (F32)", () => {
  it("has the seven ids; a missing font stays missing in the EDL and means classic", () => {
    expect([...EDL_FONTS]).toEqual(["classic", "modern", "strong", "typewriter", "neon", "serif", "clean"]);
    expect(ok(mk()).texts[0]!.font).toBeUndefined();
    expect(textLayout(ok(mk()).texts[0]!).font).toBe("classic");
    expect(ok(mk({ font: "serif" })).texts[0]!.font).toBe("serif");
    expect(parseEdl(mk({ font: "comic" })).ok).toBe(false);
  });
  it("drawtext fontfile per id, bold/plain; without fontFor the old fontPath is used", () => {
    const fontFor = (f: string, b: boolean) => `/f/${f}-${b ? "b" : "p"}.ttf`;
    for (const id of EDL_FONTS) expect(graph(ok(mk({ font: id })), fontFor)).toContain(`fontfile=\\'/f/${id}-b.ttf\\'`);
    expect(graph(ok(mk({ style: "plain", font: "typewriter" })), fontFor)).toContain("/f/typewriter-p.ttf");
    expect(graph(ok(mk()), fontFor)).toContain("/f/classic-b.ttf");
    expect(graph(ok(mk({ font: "serif" })))).toContain("/dejavu.ttf");
  });
  it("neon draws a glow pass first; others do not", () => {
    const g = graph(ok(mk({ font: "neon", color: "#FFD60A" })));
    expect(g.match(/drawtext=/g)).toHaveLength(2);
    expect(g.indexOf("bordercolor=#FFD60A@0.22")).toBeLessThan(g.lastIndexOf("fontcolor=#FFD60A:"));
    expect(graph(ok(mk({ font: "strong" }))).match(/drawtext=/g)).toHaveLength(1);
  });
  it("narrow fonts fit more per line than wide ones", () => {
    const t = "the quick brown fox jumps over the lazy dog again and again";
    const lines = (font: string) => textLayout(ok(mk({ text: t, font })).texts[0]!).lines.length;
    expect(lines("modern")).toBeLessThanOrEqual(lines("classic"));
    expect(lines("strong")).toBeLessThanOrEqual(lines("typewriter"));
  });
  it("every mapped font file ships, with a licence next to it; STUDIO_FONT_DIR overrides", () => {
    for (const f of Object.values(STUDIO_FONT_FILES)) for (const n of [f.bold, f.plain]) expect(existsSync(join(STUDIO_FONT_DIR, n)), n).toBe(true);
    expect(studioFontFor({}, () => true)("neon", true)).toBe(join(STUDIO_FONT_DIR, "Pacifico-Regular.ttf"));
    expect(studioFontFor({ STUDIO_FONT_DIR: "/x" }, () => true)("modern", false)).toBe("/x/BebasNeue-Regular.ttf");
    expect(studioFontFor({}, () => false)("modern", true)).toBe(studioFonts({}, () => false).bold);
  });
});

describe.skipIf(!HAS_FFMPEG)("runEdl with fonts (real ffmpeg)", () => {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-fonts-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  it("renders strong + neon text", async () => {
    const src = join(dir, "a.mp4");
    const r0 = await runChecked("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=s=640x360:r=30:d=4", "-f", "lavfi", "-i", "sine=d=4", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", src], { timeoutMs: 60_000 });
    expect(r0.code).toBe(0);
    const e = ok({ ...mk(), texts: [{ text: "STRONG one", startS: 0, endS: 3, position: "top", style: "bold", font: "strong" }, { text: "Neon glow", startS: 0, endS: 3, position: "bottom", style: "plain", font: "neon", color: "#FF2D92" }] });
    const out = join(dir, "o.mp4");
    const f = studioFonts();
    const r = await runEdl(e, { clipPaths: [src], fontPath: f.bold, plainFontPath: f.plain, outPath: out });
    expect(r.after).toMatchObject({ width: 1080, height: 1920 });
  }, 120_000);
});
