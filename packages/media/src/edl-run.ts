import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { edlArgs, edlLoudnessArgs, edlPieceArgs, EDL_LIMITS, joinFade, outputDuration, type Edl, type EdlInputs, type FontId } from "./edl.js";
import { run, runChecked } from "./exec.js";
import { FFMPEG_MISSING_MESSAGE, FIX_LIMITS, FixError, fileStats, type FixStats } from "./fix.js";
import { parseLoudnormMeasurement } from "./parse.js";
import { posterArgs, posterAtSeconds } from "./poster.js";
import { probe, probeLocationTagKeys } from "./probe.js";

/**
 * The renderer (F24): runs the pure args from edl.ts. Loudness pass 1 → encode into ONE new file (time-boxed) →
 * checks (length within 0.5 s of the EDL, 1080x1920, no location tag). Inputs are only read; a failed run removes
 * its own half-written output. Throws FixError in plain words.
 */

/** Alpine `font-dejavu` (the worker image, apps/worker/Dockerfile), then Debian `fonts-dejavu-core`. */
export const STUDIO_FONT_CANDIDATES = {
  bold: ["/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"],
  plain: ["/usr/share/fonts/dejavu/DejaVuSans.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"],
} as const;
/** Default font path in the worker image. Override with STUDIO_FONT_PATH (bold) / STUDIO_FONT_PLAIN_PATH. */
export const STUDIO_FONT_PATH = STUDIO_FONT_CANDIDATES.bold[0];

/** The fonts to draw with: env override, else the first candidate that exists, else the image default. */
export function studioFonts(env: Record<string, string | undefined> = process.env, exists: (p: string) => boolean = existsSync): { bold: string; plain: string } {
  const pick = (override: string | undefined, list: readonly string[]) => override?.trim() || list.find((p) => exists(p)) || list[0]!;
  const bold = pick(env.STUDIO_FONT_PATH, STUDIO_FONT_CANDIDATES.bold);
  return { bold, plain: env.STUDIO_FONT_PLAIN_PATH?.trim() || (env.STUDIO_FONT_PATH?.trim() ? bold : pick(undefined, STUDIO_FONT_CANDIDATES.plain)) };
}

/** F32: the open-licensed text fonts (assets/fonts, provenance in assets/fonts/README.md): id → bold/plain TTF file name. */
export const STUDIO_FONT_FILES: Record<FontId, { bold: string; plain: string }> = {
  classic: { bold: "Poppins-Bold.ttf", plain: "Poppins-Regular.ttf" },
  modern: { bold: "BebasNeue-Regular.ttf", plain: "BebasNeue-Regular.ttf" },
  strong: { bold: "Anton-Regular.ttf", plain: "Anton-Regular.ttf" },
  typewriter: { bold: "CourierPrime-Bold.ttf", plain: "CourierPrime-Regular.ttf" },
  neon: { bold: "Pacifico-Regular.ttf", plain: "Pacifico-Regular.ttf" },
  serif: { bold: "DMSerifDisplay-Regular.ttf", plain: "DMSerifDisplay-Regular.ttf" },
  clean: { bold: "Inter-SemiBold.ttf", plain: "Inter-SemiBold.ttf" },
};
/** Repo `assets/fonts` (same relative layout in the worker image). Override with STUDIO_FONT_DIR. */
export const STUDIO_FONT_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "assets", "fonts");

/**
 * id + weight → TTF path for `EdlInputs.fontFor`. A font file that is missing falls back to the DejaVu pair from
 * `studioFonts` so an export never fails over a font.
 */
export function studioFontFor(env: Record<string, string | undefined> = process.env, exists: (p: string) => boolean = existsSync): (font: FontId, bold: boolean) => string {
  const dir = env.STUDIO_FONT_DIR?.trim() || STUDIO_FONT_DIR;
  const fallback = studioFonts(env, exists);
  return (font, bold) => {
    const p = join(dir, STUDIO_FONT_FILES[font][bold ? "bold" : "plain"]);
    return exists(p) ? p : bold ? fallback.bold : fallback.plain;
  };
}

async function ffmpeg(args: string[], timeoutMs: number) {
  const r = await runChecked("ffmpeg", args, { timeoutMs });
  if (r.missing) throw new FixError(FFMPEG_MISSING_MESSAGE, "ffmpeg-missing");
  if (r.timedOut) throw new FixError("The render took too long and was stopped.", "timeout");
  return r;
}

export interface RunEdlInputs extends Omit<EdlInputs, "clipHasAudio" | "plainFontPath"> {
  plainFontPath?: string;
}

/**
 * Renders an EDL. `clipHasAudio` is probed here (a clip without an audio track gets silence). Every clip's out
 * point must be inside its file (checked against ffprobe, 0.05 s tolerance).
 */
export async function runEdl(edl: Edl, inputs: RunEdlInputs, opts: { timeoutMs?: number } = {}): Promise<{ outPath: string; durationS: number; after: FixStats }> {
  const timeoutMs = opts.timeoutMs ?? EDL_LIMITS.timeoutMs;
  const out = resolve(inputs.outPath);
  const reads = [...inputs.clipPaths, ...(inputs.coverPaths ?? []), ...(inputs.soundPath ? [inputs.soundPath] : [])].map((p) => resolve(p));
  if (reads.includes(out)) throw new FixError("The export must be a new file, never over a clip.", "unsafe");
  if (existsSync(out)) throw new FixError("The output file already exists; nothing was overwritten.", "unsafe");
  if (inputs.fontPath && edl.texts.length && !existsSync(inputs.fontPath)) throw new FixError("The text font is missing in the worker. Rebuild the worker image.", "refused");
  const expected = outputDuration(edl);
  // F32: id → shipped TTF unless the caller maps fonts itself (the worker jobs don't: process.env STUDIO_FONT_DIR applies).
  inputs = { ...inputs, fontFor: inputs.fontFor ?? studioFontFor() };
  try {
    const probes = new Map<string, Awaited<ReturnType<typeof probe>>>();
    for (const p of new Set([...inputs.clipPaths, ...(inputs.coverPaths ?? [])])) probes.set(p, await probe(p));
    edl.clips.forEach((c, i) => {
      const pr = probes.get(inputs.clipPaths[i]!)!;
      if (pr.durationS > 0 && c.outS > pr.durationS + 0.05) throw new FixError(`Clip ${i + 1}'s out point is past the end of the clip.`, "refused");
    });
    (edl.covers ?? []).forEach((c, i) => {
      const len = probes.get(inputs.coverPaths?.[i] ?? "")?.durationS ?? 0;
      if (len > 0 && c.inS + c.endS - c.startS > len + 0.05) throw new FixError(`Cover ${i + 1} runs past the end of its clip.`, "refused");
    });
    const hasAudio = inputs.clipPaths.map((p) => probes.get(p)!.hasAudio);
    if (edl.clips.length > EDL_LIMITS.singlePassMaxClips) {
      await renderPiecewise(edl, { ...inputs, outPath: out }, hasAudio, timeoutMs);
    } else {
      await renderSinglePass(edl, { ...inputs, outPath: out, clipHasAudio: hasAudio }, timeoutMs);
    }
    const after = await fileStats(out, timeoutMs);
    if (Math.abs(after.durationS - expected) > 0.5) throw new FixError("The video came out the wrong length, so it was not kept.");
    if (after.width !== FIX_LIMITS.padWidth || after.height !== FIX_LIMITS.padHeight) throw new FixError("The video came out the wrong size, so it was not kept.");
    if ((await probeLocationTagKeys(out)).length) throw new FixError("Location details survived, so the video was not kept.", "unsafe");
    return { outPath: out, durationS: after.durationS, after };
  } catch (err) {
    rmSync(out, { force: true }); // only the file this run wrote
    throw err instanceof FixError ? err : new FixError(`The render failed: ${String((err as Error)?.message ?? err).split("\n")[0]!.slice(0, 120)}`);
  }
}

/** Loudness pass 1 + the encode (one decoder per clip, all open at once: small edits only). */
async function renderSinglePass(edl: Edl, full: EdlInputs, timeoutMs: number): Promise<void> {
  const pass1 = await ffmpeg(edlLoudnessArgs(edl, full), timeoutMs);
  const m = pass1.code === 0 ? parseLoudnormMeasurement(pass1.stderr) : undefined;
  // Couldn't measure → loudnorm in one pass, never "leave it"; measured silence ("-inf") → loudness left as it is.
  const measured = !m ? undefined : Number.isFinite(m.inputIntegrated) ? m : null;
  const r = await ffmpeg(edlArgs(edl, full, { measured }), timeoutMs);
  if (r.code !== 0 || !existsSync(full.outPath) || statSync(full.outPath).size === 0) throw new FixError("ffmpeg couldn't make this video.");
}

const concatLine = (p: string) => `file '${p.replace(/'/g, "'\\''")}'`;

/**
 * Many clips (F27): each piece cut on its own (input seeking, one decoder at a time), the pieces joined without
 * re-encoding (concat demuxer, PCM audio so the joins are sample-exact), then the single pass over the joined file
 * as ONE clip adds the texts, the sound, the original volume and loudness. Same timeline as the single pass.
 * Pieces live in a temp folder next to the output and are removed afterwards.
 */
async function renderPiecewise(edl: Edl, inputs: RunEdlInputs, hasAudio: boolean[], timeoutMs: number): Promise<void> {
  const dir = mkdtempSync(join(dirname(inputs.outPath), ".edl-pieces-"));
  try {
    const pieces: string[] = [];
    for (const [i, c] of edl.clips.entries()) {
      const piece = join(dir, `piece-${i}.mkv`);
      const r = await ffmpeg(edlPieceArgs(c, edl.fit, inputs.clipPaths[i]!, piece, hasAudio[i] !== false, joinFade(edl, i)), timeoutMs);
      if (r.code !== 0 || !existsSync(piece) || statSync(piece).size === 0) throw new FixError(`ffmpeg couldn't cut clip ${i + 1} of this video.`);
      pieces.push(piece);
    }
    const list = join(dir, "pieces.txt");
    writeFileSync(list, `${pieces.map(concatLine).join("\n")}\n`);
    const joined = join(dir, "joined.mkv");
    const j = await ffmpeg(["-hide_banner", "-nostats", "-f", "concat", "-safe", "0", "-i", list, "-map", "0:v:0", "-map", "0:a:0", "-c", "copy", "-y", joined], timeoutMs);
    if (j.code !== 0 || !existsSync(joined)) throw new FixError("ffmpeg couldn't join the pieces of this video.");
    const D = outputDuration(edl);
    const one: Edl = { ...edl, fit: "fill", clips: [{ mediaId: edl.clips[0]!.mediaId, inS: 0, outS: D, speed: 1 }] };
    await renderSinglePass(one, { ...inputs, clipPaths: [joined], clipHasAudio: [true] }, timeoutMs);
  } finally {
    rmSync(dir, { recursive: true, force: true }); // this render's own pieces only
  }
}

/** Poster at the EDL's cover frame (or the usual 10%/1 s frame). Metadata-free JPEG (poster.ts posterArgs). */
export async function makeCoverPoster(inputPath: string, outPath: string, opts: { durationS: number; coverS: number | null }): Promise<void> {
  const at = opts.coverS != null && opts.coverS >= 0 && opts.coverS < opts.durationS ? opts.coverS : posterAtSeconds(opts.durationS);
  rmSync(outPath, { force: true });
  await run("ffmpeg", ["-v", "error", ...posterArgs(inputPath, outPath, at)]);
  if (!existsSync(outPath) || statSync(outPath).size === 0) {
    rmSync(outPath, { force: true });
    throw new Error("poster: ffmpeg produced no image");
  }
}
