/**
 * Studio edit decision list (F24, docs/design/F24.md). Pure and import-free on purpose, like reel-plan.ts: the web
 * app (server action AND the browser editor) deep-imports `@autopilot/media/src/edl.js` to validate with the exact
 * rules the worker applies. The ffmpeg runner (`runEdl`) lives in edl-run.ts so this file never pulls in node:*.
 *
 * `edlArgs` builds the whole ffmpeg encode as an argv array (never a shell string): user text only ever reaches
 * ffmpeg as one escaped drawtext option value, with `expansion=none` so `%` sequences are not expanded.
 */

export const EDL_SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;
export type EdlSpeed = (typeof EDL_SPEEDS)[number];
export const EDL_POSITIONS = ["top", "center", "bottom"] as const;
export const EDL_STYLES = ["bold", "plain"] as const;

export interface EdlClip {
  mediaId: string;
  inS: number;
  outS: number;
  speed: EdlSpeed;
}
export const TEXT_COLORS = ["#FFFFFF", "#000000", "#FFD60A", "#FF3B30", "#34C759", "#0A84FF", "#FF2D92", "#BF5AF2"] as const;
export const EDL_TEXT_BGS = ["none", "shadow", "outline", "box"] as const;
export const EDL_TEXT_ALIGNS = ["left", "center", "right"] as const;
/** Text fonts (F32): open-licensed lookalikes of Instagram's editor styles, shipped in assets/fonts. */
export const EDL_FONTS = ["classic", "modern", "strong", "typewriter", "neon", "serif"] as const;
export type FontId = (typeof EDL_FONTS)[number];
export const EDL_TEXT_SIZE = { min: 0.03, max: 0.16 } as const;
export interface EdlText {
  text: string;
  startS: number;
  endS: number;
  /** Kept for old EDLs and the quick presets; x/y win when present. */
  position: "top" | "center" | "bottom";
  /** Font weight (bold = DejaVuSans-Bold). */
  style: "bold" | "plain";
  /** 0..1 anchor in the 1080x1920 frame (y = block centre; x per align). */
  x?: number;
  y?: number;
  /** Font px as a fraction of the width, 0.03..0.16. */
  size?: number;
  color?: string;
  bg?: "none" | "shadow" | "outline" | "box";
  /** Box colour (drawn at 60% opacity). */
  bgColor?: string;
  align?: "left" | "center" | "right";
  /** Font id (F32). Missing = classic. */
  font?: FontId;
}
/**
 * Average glyph width of each font relative to classic (Poppins = 1), so the shared wrap/shrink rules keep the
 * browser preview close to the render. Rough on purpose: the preview and ffmpeg shape text on their own.
 */
export const EDL_FONT_WIDTH: Record<FontId, number> = { classic: 1, modern: 0.68, strong: 0.76, typewriter: 1, neon: 0.88, serif: 0.84 };
/** Resolved layout, shared by the renderer AND the browser preview so they match exactly. */
export interface TextLayout {
  lines: string[];
  px: number;
  lineH: number;
  x: number;
  y: number;
  align: "left" | "center" | "right";
  color: string;
  bg: "none" | "shadow" | "outline" | "box";
  bgColor: string;
  bold: boolean;
  font: FontId;
}
/** Colour grade (F33): none, or a mild moody contrast/saturation curve over the whole video (texts stay ungraded). */
export const EDL_GRADES = ["none", "moody"] as const;
export type EdlGrade = (typeof EDL_GRADES)[number];
/** The ffmpeg filter per grade (mild on purpose: a little more contrast, less saturation, slightly darker mids). */
export const EDL_GRADE_FILTERS: Record<Exclude<EdlGrade, "none">, string> = {
  moody: "eq=contrast=1.08:brightness=-0.02:saturation=0.82,curves=m='0/0.02 0.5/0.46 1/0.97'",
};

export interface EdlSound {
  soundId: string;
  offsetS: number;
  volume: number;
}
export interface Edl {
  v: 1;
  /** 1080x1920: fill = crop to cover, fit = blurred pad (fix.ts padFilters). */
  fit: "fill" | "fit";
  clips: EdlClip[];
  /** Times on the output timeline. */
  texts: EdlText[];
  /** Starts at output 0; the sound is read from offsetS (looped when shorter than the edit). */
  sound: EdlSound | null;
  originalVolume: number;
  /** Poster frame on the output timeline. */
  coverS: number | null;
  /** F33: colour grade. Missing = none (every EDL made before F33). */
  grade?: EdlGrade;
  /**
   * F33: a single kept take (a finished full log in overlay mode, a talking take) may run up to
   * EDL_LIMITS.maxLongDurationS (180 s: Instagram Reels and YouTube Shorts take up to 3 minutes). Missing = 90 s.
   */
  long?: true;
  /**
   * F33: "voice" = the clip's sound is a voice: highpass ~80 Hz and a gentle compressor before loudness, and the
   * sound bed (if any) ducked under it (sidechain). Missing = the sound as it is.
   */
  audio?: "voice";
}

export const EDL_LIMITS = {
  minDurationS: 3,
  maxDurationS: 90,
  /** F33: an EDL marked `long` (one kept take: overlay mode, talking). Studio's own limits stay 90 s. */
  maxLongDurationS: 180,
  /** Pieces on the timeline (Studio and auto edits alike, F27: a beat-cut edit has one per shot). */
  maxClips: 40,
  /** F33: a split breakdown's running tally needs up to ~45 (titles, day headers, pills, one per tally line). */
  maxTexts: 60,
  maxTextChars: 80,
  /** Shortest piece of a clip on the output timeline (a split can't leave a zero-frame sliver). */
  minPieceS: 0.1,
  minVolume: 0,
  maxVolume: 1.5,
  fadeInS: 0.3,
  fadeOutS: 1,
  width: 1080,
  height: 1920,
  fps: 30,
  /** Safe text margins (share of the height): clear of Instagram's top bar and bottom caption/buttons. */
  topMargin: 0.12,
  bottomMargin: 0.22,
  /** Kill ffmpeg after this long. */
  timeoutMs: 20 * 60_000,
  /**
   * Edits with more clips render piece by piece (edl-run.ts): each piece cut on its own (one decoder at a time,
   * input seeking), joined, then the one-clip render adds text, sound and loudness. The single pass opens one
   * decoder per clip at once, which a 40-piece edit of phone footage can't afford on a small server.
   */
  singlePassMaxClips: 4,
} as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const isNum = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const inVol = (n: unknown): n is number => isNum(n) && n >= EDL_LIMITS.minVolume && n <= EDL_LIMITS.maxVolume;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f]/;

/** Σ (outS − inS) / speed, rounded to the millisecond. */
export function outputDuration(edl: Pick<Edl, "clips">): number {
  return r3(edl.clips.reduce((n, c) => n + pieceDuration(c), 0));
}
const pieceDuration = (c: Pick<EdlClip, "inS" | "outS" | "speed">) => r3((c.outS - c.inS) / c.speed);

/**
 * Validates an EDL (an object, or its JSON text). Never throws. On success the EDL is normalised: only the known
 * keys, numbers rounded to the millisecond, text trimmed with `\r\n` folded to `\n`.
 */
export function parseEdl(raw: unknown): { ok: true; edl: Edl } | { ok: false; error: string } {
  const no = (error: string) => ({ ok: false as const, error });
  let v: unknown = raw;
  if (typeof raw === "string") {
    try {
      v = JSON.parse(raw);
    } catch {
      return no("The edit couldn't be read. Reload Studio and try again.");
    }
  }
  if (!isObj(v) || v.v !== 1) return no("The edit couldn't be read. Reload Studio and try again.");
  if (v.fit !== "fill" && v.fit !== "fit") return no("Pick Fit or Fill.");

  if (!Array.isArray(v.clips) || v.clips.length === 0) return no("Add at least one clip.");
  if (v.clips.length > EDL_LIMITS.maxClips) return no(`Use at most ${EDL_LIMITS.maxClips} clips.`);
  const clips: EdlClip[] = [];
  for (const [i, c] of v.clips.entries()) {
    const n = i + 1;
    if (!isObj(c) || typeof c.mediaId !== "string" || !UUID.test(c.mediaId)) return no(`Clip ${n} isn't a library clip.`);
    if (!isNum(c.inS) || !isNum(c.outS) || c.inS < 0) return no(`Clip ${n}: the in and out points must be plain numbers.`);
    if (c.outS <= c.inS) return no(`Clip ${n}: the out point must be after the in point.`);
    if (!(EDL_SPEEDS as readonly unknown[]).includes(c.speed)) return no(`Clip ${n}: pick a speed from the menu.`);
    const clip: EdlClip = { mediaId: c.mediaId.toLowerCase(), inS: r3(c.inS), outS: r3(c.outS), speed: c.speed as EdlSpeed };
    if (pieceDuration(clip) < EDL_LIMITS.minPieceS) return no(`Clip ${n} is too short. Make it longer or delete it.`);
    clips.push(clip);
  }
  const total = outputDuration({ clips });
  if (total < EDL_LIMITS.minDurationS) return no(`The video must be at least ${EDL_LIMITS.minDurationS} seconds long.`);
  const maxD = v.long === true ? EDL_LIMITS.maxLongDurationS : EDL_LIMITS.maxDurationS;
  if (total > maxD) return no(`The video can be at most ${maxD} seconds long. Trim it shorter.`);

  const rawTexts = v.texts ?? [];
  if (!Array.isArray(rawTexts)) return no("The text overlays couldn't be read.");
  if (rawTexts.length > EDL_LIMITS.maxTexts) return no(`Use at most ${EDL_LIMITS.maxTexts} text overlays.`);
  const texts: EdlText[] = [];
  for (const [i, t] of rawTexts.entries()) {
    const n = i + 1;
    if (!isObj(t) || typeof t.text !== "string") return no(`Text ${n} couldn't be read.`);
    const text = t.text.replace(/\r\n?/g, "\n").trim();
    if (!text) return no(`Text ${n} is empty. Type something or delete it.`);
    if ([...text].length > EDL_LIMITS.maxTextChars) return no(`Text ${n} is over ${EDL_LIMITS.maxTextChars} characters.`);
    if (CONTROL.test(text)) return no(`Text ${n} has characters that can't be drawn.`);
    if (!isNum(t.startS) || !isNum(t.endS) || t.startS < 0) return no(`Text ${n}: the start and end must be plain numbers.`);
    if (t.endS <= t.startS) return no(`Text ${n}: the end must be after the start.`);
    if (t.startS >= total) return no(`Text ${n} starts after the video ends.`);
    if (!(EDL_POSITIONS as readonly unknown[]).includes(t.position)) return no(`Text ${n}: pick top, center or bottom.`);
    if (!(EDL_STYLES as readonly unknown[]).includes(t.style)) return no(`Text ${n}: pick bold or plain.`);
    const out: EdlText = { text, startS: r3(t.startS), endS: r3(Math.min(t.endS, total)), position: t.position as EdlText["position"], style: t.style as EdlText["style"] };
    for (const k of ["x", "y"] as const) {
      if (t[k] == null) continue;
      if (!isNum(t[k]) || (t[k] as number) < 0 || (t[k] as number) > 1) return no(`Text ${n}: the position must be between 0 and 1.`);
      out[k] = r3(t[k] as number);
    }
    if (t.size != null) {
      if (!isNum(t.size) || t.size < EDL_TEXT_SIZE.min || t.size > EDL_TEXT_SIZE.max) return no(`Text ${n}: the size must be between ${EDL_TEXT_SIZE.min} and ${EDL_TEXT_SIZE.max}.`);
      out.size = r3(t.size);
    }
    for (const k of ["color", "bgColor"] as const) {
      if (t[k] == null) continue;
      const hit = typeof t[k] === "string" ? TEXT_COLORS.find((c) => c === (t[k] as string).toUpperCase()) : undefined;
      if (!hit) return no(`Text ${n}: pick a colour from the palette.`);
      out[k] = hit;
    }
    if (t.bg != null) {
      if (!(EDL_TEXT_BGS as readonly unknown[]).includes(t.bg)) return no(`Text ${n}: pick none, shadow, outline or box.`);
      out.bg = t.bg as EdlText["bg"];
    }
    if (t.font != null) {
      if (!(EDL_FONTS as readonly unknown[]).includes(t.font)) return no(`Text ${n}: pick a font from the list.`);
      out.font = t.font as FontId;
    }
    if (t.align != null) {
      if (!(EDL_TEXT_ALIGNS as readonly unknown[]).includes(t.align)) return no(`Text ${n}: pick left, center or right.`);
      out.align = t.align as EdlText["align"];
    }
    texts.push(out);
  }

  let sound: EdlSound | null = null;
  if (v.sound != null) {
    const s = v.sound;
    if (!isObj(s) || typeof s.soundId !== "string" || !UUID.test(s.soundId)) return no("Pick a sound from Sounds (or none).");
    if (!isNum(s.offsetS) || s.offsetS < 0) return no("The sound start must be a plain number.");
    if (!inVol(s.volume)) return no(`Volumes go from ${EDL_LIMITS.minVolume} to ${EDL_LIMITS.maxVolume}.`);
    sound = { soundId: s.soundId.toLowerCase(), offsetS: r3(s.offsetS), volume: r3(s.volume) };
  }
  if (!inVol(v.originalVolume)) return no(`Volumes go from ${EDL_LIMITS.minVolume} to ${EDL_LIMITS.maxVolume}.`);

  let coverS: number | null = null;
  if (v.coverS != null) {
    if (!isNum(v.coverS) || v.coverS < 0 || v.coverS >= total) return no("The cover frame must be inside the video.");
    coverS = r3(v.coverS);
  }
  if (v.grade != null && !(EDL_GRADES as readonly unknown[]).includes(v.grade)) return no("Pick a colour look from the list.");
  // Only a real grade (and the F33 flags when set) are kept, so an EDL without them reads back exactly as before.
  const grade = v.grade === "moody" ? { grade: "moody" as const } : {};
  if (v.audio != null && v.audio !== "voice") return no("The sound treatment couldn't be read.");
  const extra = { ...(v.long === true ? { long: true as const } : {}), ...(v.audio === "voice" ? { audio: "voice" as const } : {}) };
  return { ok: true, edl: { v: 1, fit: v.fit, clips, texts, sound, originalVolume: r3(v.originalVolume), coverS, ...grade, ...extra } };
}

// ---------- ffmpeg args (pure) ----------

const f = (n: number) => String(r3(n));
const AFMT = "aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo";
const LUFS = { I: -14, TP: -1.5, LRA: 11 } as const;
/** Same container/codec output as fix.ts ENCODE_ARGS (kept literal here so this file stays import-free). */
const META = ["-map_metadata", "-1", "-map_chapters", "-1"];
const AAC = ["-c:a", "aac", "-b:a", "192k", "-ar", "48000"];
const X264 = ["-c:v", "libx264", "-profile:v", "high", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p"];

/** Loudnorm pass-1 numbers (parse.ts LoudnormMeasurement, same shape). */
export interface EdlLoudness {
  inputIntegrated: number;
  inputTruePeak: number;
  inputLra: number;
  inputThreshold: number;
  targetOffset: number;
}

export interface EdlInputs {
  /** One path per clip, in EDL order (the same file may repeat: it's downloaded once, read per clip). */
  clipPaths: string[];
  soundPath?: string;
  /** TTF for "bold" texts (and "plain" ones when plainFontPath is absent). Used when fontFor is absent. */
  fontPath: string;
  plainFontPath?: string;
  /** F32: the TTF for a font id + weight (edl-run.ts studioFontFor). Absent = every text uses fontPath/plainFontPath. */
  fontFor?: (font: FontId, bold: boolean) => string;
  outPath: string;
  /** Per clip: does the file have an audio track? Default true. A clip without one gets silence (anullsrc). */
  clipHasAudio?: boolean[];
}

export interface EdlArgsOptions {
  /** Pass-2 loudnorm with these numbers; null = leave loudness as it is (silent audio); absent = one-pass loudnorm. */
  measured?: EdlLoudness | null;
}

/**
 * Escapes a value for a drawtext option inside -filter_complex. Level 1 (option parser): wrapped in single quotes,
 * a `'` becomes `'\''`. Level 2 (graph parser): every `\ ' [ ] , ;` gets a backslash. `%` needs nothing because
 * the filter runs with expansion=none; `:` is inside the quotes. Newlines never get here: texts are wrapped into one drawtext per line.
 */
export function escapeDrawtext(s: string): string {
  const quoted = `'${s.replace(/'/g, `'\\''`)}'`;
  return quoted.replace(/[\\'[\],;]/g, (c) => `\\${c}`);
}

/** The 1080x1920 fit for one clip, labels suffixed with the clip index (fix.ts padFilters for "fit"). */
function fitFilters(i: number, v: string, fit: Edl["fit"]): string[] {
  const W = EDL_LIMITS.width;
  const H = EDL_LIMITS.height;
  if (fit === "fill") return [`${v}scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1,format=yuv420p[v${i}]`];
  // Same graph as fix.ts padFilters (blurred, cropped copy behind the scaled clip), per-clip labels.
  return [
    `${v}split[v_fg${i}][v_bg${i}]`,
    `[v_bg${i}]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},boxblur=20:2[v_blur${i}]`,
    `[v_fg${i}]scale=${W}:${H}:force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2[v_top${i}]`,
    `[v_blur${i}][v_top${i}]overlay=(W-w)/2:(H-h)/2,setsar=1,format=yuv420p[v${i}]`,
  ];
}

/** Lossless-enough intermediate for piecewise renders: H.264 veryfast CRF 16, PCM audio (no AAC priming at the joins). */
export const EDL_PIECE_CODEC = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "16", "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", "-ar", "48000"] as const;

/**
 * One piece of a piecewise render (pure): the clip's window read with input seeking, at its speed, fitted to
 * 1080x1920 at 30 fps, audio as PCM (silence when the clip has none), exactly the piece's output duration. All
 * metadata dropped. Write it to a .mkv (the pieces are joined with the concat demuxer).
 */
export function edlPieceArgs(c: EdlClip, fit: Edl["fit"], input: string, outPath: string, hasAudio = true): string[] {
  const d = pieceDuration(c);
  const src = r3(c.outS - c.inS);
  const pts = c.speed === 1 ? "PTS-STARTPTS" : `(PTS-STARTPTS)/${c.speed}`;
  const video = fitFilters(0, `[0:v:0]trim=start=0:end=${f(src)},setpts=${pts},fps=${EDL_LIMITS.fps},`, fit);
  const tempo = c.speed === 1 ? "" : `atempo=${c.speed},`;
  const audio = hasAudio
    ? `[0:a:0]atrim=start=0:end=${f(src)},asetpts=PTS-STARTPTS,${tempo}${AFMT},apad=whole_dur=${f(d)},atrim=end=${f(d)},asetpts=PTS-STARTPTS[a0]`
    : `anullsrc=channel_layout=stereo:sample_rate=48000,${AFMT},atrim=end=${f(d)},asetpts=PTS-STARTPTS[a0]`;
  return [
    "-hide_banner",
    "-nostats",
    ...(c.inS > 0 ? ["-ss", f(c.inS)] : []),
    "-t",
    f(src + 0.5),
    "-i",
    input,
    "-filter_complex",
    [...video, audio].join(";"),
    "-map",
    "[v0]",
    "-map",
    "[a0]",
    ...EDL_PIECE_CODEC,
    "-r",
    String(EDL_LIMITS.fps),
    "-t",
    f(d),
    "-sn",
    "-dn",
    ...META,
    "-y",
    outPath,
  ];
}

/** Characters per line before a text wraps (drawtext never wraps by itself). */
export const EDL_WRAP_CHARS = 20;

/** Word-wraps a text overlay (explicit newlines kept; a word longer than a line is broken). Pure. */
export function wrapText(text: string, max: number = EDL_WRAP_CHARS): string[] {
  const out: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (let word of para.split(/\s+/).filter(Boolean)) {
      while ([...word].length > max) {
        if (line) out.push(line);
        line = "";
        out.push([...word].slice(0, max).join(""));
        word = [...word].slice(max).join("");
      }
      if (!word) continue;
      if (!line) line = word;
      else if ([...line].length + 1 + [...word].length <= max) line = `${line} ${word}`;
      else {
        out.push(line);
        line = word;
      }
    }
    if (line) out.push(line);
  }
  return out;
}

/**
 * Resolves a text's layout (defaults, wrap, shrink-to-fit, clamping). Pure; the browser preview calls it too so the
 * preview and the render agree.
 */
export function textLayout(t: EdlText): TextLayout {
  const W = EDL_LIMITS.width;
  const H = EDL_LIMITS.height;
  const bold = t.style === "bold";
  const size = Math.min(EDL_TEXT_SIZE.max, Math.max(EDL_TEXT_SIZE.min, t.size ?? (bold ? 0.07 : 0.06)));
  let px = Math.round(size * W);
  const font = t.font ?? "classic";
  const fw = EDL_FONT_WIDTH[font];
  const maxChars = Math.max(4, Math.floor((0.9 * W) / (px * 0.55 * fw)));
  const lines = wrapText(t.text, maxChars);
  const longest = Math.max(1, ...lines.map((l) => [...l].length));
  if (longest * px * 0.6 * fw > 0.92 * W) px = Math.floor((0.92 * W) / (longest * 0.6 * fw));
  const lineH = Math.round(px * 1.3);
  const half = (lines.length * lineH) / 2 / H;
  const rawY = t.y ?? (t.position === "top" ? EDL_LIMITS.topMargin + half : t.position === "center" ? 0.5 : 1 - EDL_LIMITS.bottomMargin - half);
  const y = r3(Math.min(Math.max(rawY, Math.min(half, 0.5)), Math.max(1 - half, 0.5)));
  const x = r3(Math.min(1, Math.max(0, t.x ?? 0.5)));
  return {
    lines,
    px,
    lineH,
    x,
    y,
    align: t.align ?? "center",
    color: t.color ?? "#FFFFFF",
    bg: t.bg ?? (font === "neon" ? "none" : bold ? "box" : "shadow"),
    bgColor: t.bgColor ?? "#000000",
    bold,
    font,
  };
}

/** One drawtext per wrapped line, positioned from `textLayout`. */
function drawtexts(t: EdlText, fontPath: string): string[] {
  const W = EDL_LIMITS.width;
  const H = EDL_LIMITS.height;
  const L = textLayout(t);
  const blockH = L.lines.length * L.lineH;
  const top = L.y * H - blockH / 2;
  const X = Math.round(L.x * W);
  const xe = L.align === "center" ? `${X}-text_w/2` : L.align === "right" ? `${X}-text_w` : `${X}`;
  const look =
    L.bg === "box"
      ? `box=1:boxcolor=${L.bgColor}@0.6:boxborderw=${Math.round(L.px * 0.22)}`
      : L.bg === "shadow"
        ? "shadowcolor=black@0.6:shadowx=3:shadowy=3"
        : L.bg === "outline"
          ? `borderw=${Math.max(2, Math.round(L.px * 0.07))}:bordercolor=${L.color.toUpperCase() === "#000000" ? "white" : "black"}`
          : "";
  const when = `enable='between(t,${f(t.startS)},${f(t.endS)})'`;
  const one = (line: string, k: number, extra: string, color: string) =>
    `drawtext=fontfile=${escapeDrawtext(fontPath)}:expansion=none:text=${escapeDrawtext(line)}` +
    `:fontcolor=${color}:fontsize=${L.px}:${extra ? `${extra}:` : ""}x='max(0,min(w-text_w,${xe}))':y=${Math.round(top + k * L.lineH)}:${when}`;
  // neon: a soft glow pass first (wide border + shadow in the text colour at low alpha), then the text on top.
  const glow =
    L.font === "neon"
      ? L.lines.map((line, k) => one(line, k, `borderw=${Math.max(3, Math.round(L.px * 0.14))}:bordercolor=${L.color}@0.22:shadowcolor=${L.color}@0.35:shadowx=0:shadowy=0`, `${L.color}@0.0`))
      : [];
  return [...glow, ...L.lines.map((line, k) => one(line, k, look, L.color))];
}

/** F33 voice polish: rumble off below ~80 Hz, a gentle compressor (loudnorm then brings it to −14 LUFS). */
export const EDL_VOICE_FILTER = "highpass=f=80,acompressor=threshold=0.125:ratio=3:attack=15:release=250:makeup=1.5";
/** F33: the bed ducks about 10 dB while the voice talks, and comes back slowly. */
export const EDL_DUCK_FILTER = "sidechaincompress=threshold=0.02:ratio=6:attack=20:release=600";

/** The grade's filters (pure): none → []. */
export function gradeFilters(grade: EdlGrade | null | undefined): string[] {
  return grade && grade !== "none" ? [EDL_GRADE_FILTERS[grade]] : [];
}

/** The whole graph up to `[v_out]` and `[a_mix]` (pure). */
export function edlGraph(edl: Edl, inputs: Omit<EdlInputs, "outPath">): { video: string[]; audio: string[]; durationS: number } {
  const n = edl.clips.length;
  if (inputs.clipPaths.length !== n) throw new Error("edlArgs: one clip path per clip");
  if (edl.sound && !inputs.soundPath) throw new Error("edlArgs: this edit needs a sound file");
  const D = outputDuration(edl);
  const video: string[] = [];
  const audio: string[] = [];
  edl.clips.forEach((c, i) => {
    const d = pieceDuration(c);
    const pts = c.speed === 1 ? "PTS-STARTPTS" : `(PTS-STARTPTS)/${c.speed}`;
    video.push(...fitFilters(i, `[${i}:v:0]trim=start=${f(c.inS)}:end=${f(c.outS)},setpts=${pts},fps=${EDL_LIMITS.fps},`, edl.fit));
    // atempo accepts 0.5..100, so every menu speed is one filter (0.5 included).
    const tempo = c.speed === 1 ? "" : `atempo=${c.speed},`;
    const src =
      inputs.clipHasAudio?.[i] === false
        ? `anullsrc=channel_layout=stereo:sample_rate=48000,${AFMT}`
        : `[${i}:a:0]atrim=start=${f(c.inS)}:end=${f(c.outS)},asetpts=PTS-STARTPTS,${tempo}${AFMT}`;
    audio.push(`${src},apad=whole_dur=${f(d)},atrim=end=${f(d)},asetpts=PTS-STARTPTS[a${i}]`);
  });
  const pairs = edl.clips.map((_, i) => `[v${i}][a${i}]`).join("");
  const plain = inputs.plainFontPath ?? inputs.fontPath;
  const texts = edl.texts.flatMap((t) =>
    drawtexts(t, inputs.fontFor ? inputs.fontFor(t.font ?? "classic", t.style === "bold") : t.style === "bold" ? inputs.fontPath : plain),
  );
  // F33: the grade goes on the picture before the texts, so labels stay pure white.
  const look = [...gradeFilters(edl.grade), ...texts];
  video.push(`${pairs}concat=n=${n}:v=1:a=1[v_cat][a_cat]`, `[v_cat]${look.length ? look.join(",") : "null"}[v_out]`);

  const voice = edl.audio === "voice";
  audio.push(`[a_cat]volume=${f(edl.originalVolume)}${voice ? `,${EDL_VOICE_FILTER}` : ""}[a_orig]`);
  if (edl.sound) {
    const s = edl.sound;
    const fadeOutAt = Math.max(0, D - EDL_LIMITS.fadeOutS);
    audio.push(
      `[${n}:a:0]atrim=start=${f(s.offsetS)}:end=${f(s.offsetS + D)},asetpts=PTS-STARTPTS,${AFMT},volume=${f(s.volume)},` +
        `afade=t=in:st=0:d=${f(EDL_LIMITS.fadeInS)},afade=t=out:st=${f(fadeOutAt)}:d=${f(EDL_LIMITS.fadeOutS)}[a_snd]`,
    );
    if (voice) {
      // F33: the bed ducks under the voice (sidechain on the polished voice), then both are mixed.
      audio.push(`[a_orig]asplit=2[a_voice][a_key]`, `[a_snd][a_key]${EDL_DUCK_FILTER}[a_duck]`, `[a_voice][a_duck]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[a_mix]`);
    } else {
      audio.push(`[a_orig][a_snd]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[a_mix]`);
    }
  } else {
    audio.push(`[a_orig]anull[a_mix]`);
  }
  return { video, audio, durationS: D };
}

/** `-i` per clip, then the sound looped (`-stream_loop -1`; atrim cuts it to length). */
function inputArgs(edl: Edl, inputs: Omit<EdlInputs, "outPath">): string[] {
  return [...inputs.clipPaths.flatMap((p) => ["-i", p]), ...(edl.sound ? ["-stream_loop", "-1", "-i", inputs.soundPath!] : [])];
}

const loudnormOnePass = () => `loudnorm=I=${LUFS.I}:TP=${LUFS.TP}:LRA=${LUFS.LRA}`;
const loudnormApply = (m: EdlLoudness) => {
  const g = (n: number) => (Number.isFinite(n) ? String(n) : "0");
  return (
    `loudnorm=I=${LUFS.I}:TP=${LUFS.TP}:LRA=${LUFS.LRA}:measured_I=${g(m.inputIntegrated)}:measured_TP=${g(m.inputTruePeak)}` +
    `:measured_LRA=${g(m.inputLra)}:measured_thresh=${g(m.inputThreshold)}:offset=${g(m.targetOffset)}:linear=true:print_format=summary`
  );
};

/** Loudnorm pass 1 (pure): measures the final mixed audio; video is not decoded. */
export function edlLoudnessArgs(edl: Edl, inputs: Omit<EdlInputs, "outPath">): string[] {
  const { audio } = edlGraph(edl, inputs);
  // The encode joins picture and sound in one concat (in `video`); without the picture the sound needs its own,
  // or [a_cat] doesn't exist, ffmpeg fails and the video keeps whatever loudness it had (every edit up to 2026-12-22).
  const n = edl.clips.length;
  const join = `${edl.clips.map((_, i) => `[a${i}]`).join("")}concat=n=${n}:v=0:a=1[a_cat]`;
  return [
    "-hide_banner",
    "-nostats",
    ...inputArgs(edl, inputs),
    "-filter_complex",
    [...audio.slice(0, n), join, ...audio.slice(n), `[a_mix]loudnorm=I=${LUFS.I}:TP=${LUFS.TP}:LRA=${LUFS.LRA}:print_format=json[a_m]`].join(";"),
    "-map",
    "[a_m]",
    "-f",
    "null",
    "-",
  ];
}

/**
 * The encode (pure): per clip trim + setpts/atempo + 1080x1920 at 30 fps → concat → drawtext windows → original ×
 * originalVolume amix sound × volume (faded) → loudnorm → H.264/AAC. `-t` bounds the output (the looped sound is
 * infinite). All metadata and chapters dropped.
 */
export function edlArgs(edl: Edl, inputs: EdlInputs, opts: EdlArgsOptions = {}): string[] {
  const { video, audio, durationS } = edlGraph(edl, inputs);
  const norm = opts.measured === null ? "" : opts.measured ? `${loudnormApply(opts.measured)},` : `${loudnormOnePass()},`;
  return [
    "-hide_banner",
    "-nostats",
    ...inputArgs(edl, inputs),
    "-filter_complex",
    [...video, ...audio, `[a_mix]${norm}aresample=48000[a_out]`].join(";"),
    "-map",
    "[v_out]",
    "-map",
    "[a_out]",
    ...AAC,
    ...X264,
    "-r",
    String(EDL_LIMITS.fps),
    "-t",
    f(durationS),
    "-sn",
    "-dn",
    ...META,
    "-movflags",
    "+faststart",
    "-y",
    inputs.outPath,
  ];
}
