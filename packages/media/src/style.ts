/**
 * Auto-edit styles (F27, docs/design/F27.md). One style per video type, stored in `settings` as `style.workout` /
 * `style.physique`; when the key is absent the defaults below apply. Pure (zod only, no node:*), so the web app
 * may deep-import `@autopilot/media/src/style.js` for the Styles page and validate with the exact worker rules.
 */
import { z } from "zod";
import { EDL_FONTS, type FontId } from "./edl.js";

export const STYLE_TYPES = ["workout", "physique"] as const;
export type StyleType = (typeof STYLE_TYPES)[number];
export const isStyleType = (v: unknown): v is StyleType => typeof v === "string" && (STYLE_TYPES as readonly string[]).includes(v);

export const STYLE_SPEEDS = [1, 0.75, 1.25] as const;
export type StyleSpeed = (typeof STYLE_SPEEDS)[number];

export type StyleMusic = { mode: "library"; soundId: string | null; volume: number } | { mode: "in-app" } | { mode: "none" };

export interface EditStyle {
  v: 1;
  type: StyleType;
  /** Target output length, 5..60 s. */
  lengthS: [number, number];
  /** Shot length range, 0.4..6 s. */
  shotS: [number, number];
  /** Cut on the music's beats (needs a sound). */
  beatSync: boolean;
  /** action = highest-motion windows (reps); steady = lowest-motion, best-lit window (physique). */
  pick: "action" | "steady";
  /** Distinct source clips per edit, 1..12. */
  maxClips: number;
  speed: StyleSpeed;
  /** 0..1.5 (gym noise ~0.15; voiceover 1). */
  originalVolume: number;
  /**
   * library = a bed from Sounds (soundId null = the job picks one of the library's sounds per edit);
   * in-app = no bed, TikTok goes as an inbox draft so the creator adds a trending sound in TikTok; none = no bed.
   */
  music: StyleMusic;
  /** Text from the hook bank / analysis, shown from the start for durationS, in `font` (F32 ids; default classic). */
  hookText: { on: boolean; position: "top" | "center"; durationS: number; font: FontId };
  fit: "fill" | "fit";
}

/** Every bound the style must hold (the Styles page sliders use the same numbers). */
export const STYLE_BOUNDS = {
  lengthS: { min: 5, max: 60 },
  shotS: { min: 0.4, max: 6 },
  maxClips: { min: 1, max: 12 },
  volume: { min: 0, max: 1.5 },
  hookDurationS: { min: 0.5, max: 10 },
  /** The hook text's font (F32's open-licensed Instagram lookalikes, shipped in assets/fonts). */
  hookFonts: EDL_FONTS,
} as const;

/** Plain names for the hook fonts (Styles page, "what changed"). */
export const HOOK_FONT_LABEL: Record<FontId, string> = { classic: "Classic", modern: "Modern", strong: "Strong", typewriter: "Typewriter", neon: "Neon", serif: "Serif", clean: "Clean" };
export const DEFAULT_HOOK_FONT: FontId = "classic";

export const DEFAULT_STYLES: Record<StyleType, EditStyle> = {
  workout: {
    v: 1,
    type: "workout",
    lengthS: [15, 30],
    shotS: [1, 2.2],
    beatSync: true,
    pick: "action",
    maxClips: 8,
    speed: 1,
    originalVolume: 0.15,
    music: { mode: "library", soundId: null, volume: 0.8 },
    hookText: { on: true, position: "top", durationS: 2.5, font: "classic" },
    fit: "fill",
  },
  physique: {
    v: 1,
    type: "physique",
    lengthS: [6, 12],
    shotS: [3, 6],
    beatSync: false,
    pick: "steady",
    maxClips: 3,
    speed: 1, // 0.75 is available, off by default
    originalVolume: 0,
    music: { mode: "library", soundId: null, volume: 0.8 },
    hookText: { on: true, position: "top", durationS: 2.5, font: "classic" },
    fit: "fill",
  },
};

/** The settings key a type's style lives under. */
export const styleKey = (type: StyleType): string => `style.${type}`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const num = (min: number, max: number) => z.number().finite().min(min).max(max);
const range = (min: number, max: number) =>
  z
    .tuple([num(min, max), num(min, max)])
    .refine(([a, b]) => a <= b, { message: "the low end must not be above the high end" })
    .transform(([a, b]) => [r3(a), r3(b)] as [number, number]);
const vol = num(STYLE_BOUNDS.volume.min, STYLE_BOUNDS.volume.max).transform(r3);

export const EditStyleSchema = z.object({
  v: z.literal(1),
  type: z.enum(STYLE_TYPES),
  lengthS: range(STYLE_BOUNDS.lengthS.min, STYLE_BOUNDS.lengthS.max),
  shotS: range(STYLE_BOUNDS.shotS.min, STYLE_BOUNDS.shotS.max),
  beatSync: z.boolean(),
  pick: z.enum(["action", "steady"]),
  maxClips: z.number().int().min(STYLE_BOUNDS.maxClips.min).max(STYLE_BOUNDS.maxClips.max),
  speed: z.union([z.literal(1), z.literal(0.75), z.literal(1.25)]),
  originalVolume: vol,
  music: z.discriminatedUnion("mode", [
    z.object({
      mode: z.literal("library"),
      soundId: z
        .string()
        .regex(UUID)
        .transform((s) => s.toLowerCase())
        .nullable(),
      volume: vol,
    }),
    z.object({ mode: z.literal("in-app") }),
    z.object({ mode: z.literal("none") }),
  ]),
  hookText: z.object({
    on: z.boolean(),
    position: z.enum(["top", "center"]),
    durationS: num(STYLE_BOUNDS.hookDurationS.min, STYLE_BOUNDS.hookDurationS.max).transform(r3),
    // Styles saved before F32 have no font: classic.
    font: z.enum(EDL_FONTS).default(DEFAULT_HOOK_FONT),
  }),
  fit: z.enum(["fill", "fit"]),
});

/** Plain words for the first zod problem (the Styles page shows it). */
function plainError(issue: z.core.$ZodIssue | undefined): string {
  if (!issue) return "The style couldn't be read.";
  const path = issue.path.join(".");
  const label: Record<string, string> = {
    lengthS: `Length must be between ${STYLE_BOUNDS.lengthS.min} and ${STYLE_BOUNDS.lengthS.max} seconds`,
    shotS: `Shot length must be between ${STYLE_BOUNDS.shotS.min} and ${STYLE_BOUNDS.shotS.max} seconds`,
    maxClips: `Clips per edit must be a whole number from ${STYLE_BOUNDS.maxClips.min} to ${STYLE_BOUNDS.maxClips.max}`,
    speed: "Speed must be 0.75×, 1× or 1.25×",
    originalVolume: `Volumes go from ${STYLE_BOUNDS.volume.min} to ${STYLE_BOUNDS.volume.max}`,
    "music.volume": `Volumes go from ${STYLE_BOUNDS.volume.min} to ${STYLE_BOUNDS.volume.max}`,
    "music.soundId": "Pick a sound from Sounds (or none)",
    "hookText.durationS": `Hook text shows for ${STYLE_BOUNDS.hookDurationS.min} to ${STYLE_BOUNDS.hookDurationS.max} seconds`,
    "hookText.font": "Pick a text font from the list",
  };
  const key = Object.keys(label).find((k) => path === k || path.startsWith(`${k}.`));
  return key ? `${label[key]}.` : `The style couldn't be read (${path || "style"}).`;
}

/** Validates a stored or edited style (an object, or its JSON text). Never throws; numbers rounded to the ms. */
export function parseStyle(raw: unknown): { ok: true; style: EditStyle } | { ok: false; error: string } {
  let v: unknown = raw;
  if (typeof raw === "string") {
    try {
      v = JSON.parse(raw);
    } catch {
      return { ok: false, error: "The style couldn't be read." };
    }
  }
  const r = EditStyleSchema.safeParse(v);
  if (!r.success) return { ok: false, error: plainError(r.error.issues[0]) };
  return { ok: true, style: r.data as EditStyle };
}

/** The stored style for a type, else the default (a stored value of the wrong type or shape falls back too). */
export function styleOrDefault(type: StyleType, raw: unknown): EditStyle {
  if (raw == null) return structuredClone(DEFAULT_STYLES[type]);
  const p = parseStyle(raw);
  return p.ok && p.style.type === type ? p.style : structuredClone(DEFAULT_STYLES[type]);
}

const clampN = (n: number, min: number, max: number) => (Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : min);
const clampRange = (a: number, b: number, min: number, max: number): [number, number] => {
  const lo = r3(clampN(Math.min(a, b), min, max));
  const hi = r3(clampN(Math.max(a, b), min, max));
  return [lo, hi];
};

/**
 * Forces a style-like object inside every bound (style-learn: measured numbers mapped onto a style). Unknown or
 * invalid fields take the type's default. Always returns a style that passes parseStyle.
 */
export function clampStyle(s: Partial<EditStyle> & { type: StyleType }): EditStyle {
  const d = DEFAULT_STYLES[s.type];
  const B = STYLE_BOUNDS;
  const lengthS = Array.isArray(s.lengthS) ? clampRange(Number(s.lengthS[0]), Number(s.lengthS[1]), B.lengthS.min, B.lengthS.max) : d.lengthS;
  const shotS = Array.isArray(s.shotS) ? clampRange(Number(s.shotS[0]), Number(s.shotS[1]), B.shotS.min, B.shotS.max) : d.shotS;
  const speed = (STYLE_SPEEDS as readonly number[]).includes(Number(s.speed)) ? (Number(s.speed) as StyleSpeed) : d.speed;
  const music: StyleMusic =
    s.music?.mode === "library"
      ? { mode: "library", soundId: typeof s.music.soundId === "string" && UUID.test(s.music.soundId) ? s.music.soundId.toLowerCase() : null, volume: r3(clampN(Number(s.music.volume), B.volume.min, B.volume.max)) }
      : s.music?.mode === "in-app" || s.music?.mode === "none"
        ? { mode: s.music.mode }
        : structuredClone(d.music);
  const out: EditStyle = {
    v: 1,
    type: s.type,
    lengthS,
    shotS,
    beatSync: typeof s.beatSync === "boolean" ? s.beatSync : d.beatSync,
    pick: s.pick === "action" || s.pick === "steady" ? s.pick : d.pick,
    maxClips: Math.round(clampN(Number(s.maxClips ?? d.maxClips), B.maxClips.min, B.maxClips.max)),
    speed,
    originalVolume: r3(clampN(Number(s.originalVolume ?? d.originalVolume), B.volume.min, B.volume.max)),
    music,
    hookText: {
      on: typeof s.hookText?.on === "boolean" ? s.hookText.on : d.hookText.on,
      position: s.hookText?.position === "top" || s.hookText?.position === "center" ? s.hookText.position : d.hookText.position,
      durationS: r3(clampN(Number(s.hookText?.durationS ?? d.hookText.durationS), B.hookDurationS.min, B.hookDurationS.max)),
      font: (EDL_FONTS as readonly unknown[]).includes(s.hookText?.font) ? s.hookText!.font : d.hookText.font,
    },
    fit: s.fit === "fill" || s.fit === "fit" ? s.fit : d.fit,
  };
  return out;
}

/** One changed setting, in plain words, for "shows what changed" (refine, learn from examples). */
export interface StyleChange {
  field: string;
  label: string;
  from: string;
  to: string;
}

const fmtS = (n: number) => `${Number(n.toFixed(2))} s`;
const fmtRange = (r: [number, number]) => (r[0] === r[1] ? fmtS(r[0]) : `${Number(r[0].toFixed(2))}–${fmtS(r[1])}`);
const fmtVol = (n: number) => `${Math.round(n * 100)}%`;
const fmtMusic = (m: StyleMusic) =>
  m.mode === "library" ? `Sound from Sounds (${m.soundId ? "chosen sound" : "any sound"}, ${fmtVol(m.volume)})` : m.mode === "in-app" ? "Add sound in TikTok instead" : "No music";

/** Field-by-field differences between two styles, in plain words (empty = the same). Pure. */
export function styleDiff(a: EditStyle, b: EditStyle): StyleChange[] {
  const out: StyleChange[] = [];
  const add = (field: string, label: string, from: string, to: string) => {
    if (from !== to) out.push({ field, label, from, to });
  };
  add("lengthS", "Length", fmtRange(a.lengthS), fmtRange(b.lengthS));
  add("shotS", "Shot length", fmtRange(a.shotS), fmtRange(b.shotS));
  add("beatSync", "Cut on the beat", a.beatSync ? "On" : "Off", b.beatSync ? "On" : "Off");
  add("pick", "Which moments", a.pick === "action" ? "The reps (most movement)" : "Steady poses (least movement)", b.pick === "action" ? "The reps (most movement)" : "Steady poses (least movement)");
  add("maxClips", "Clips per edit", `up to ${a.maxClips}`, `up to ${b.maxClips}`);
  add("speed", "Speed", `${a.speed}×`, `${b.speed}×`);
  add("originalVolume", "Clip sound", fmtVol(a.originalVolume), fmtVol(b.originalVolume));
  add("music", "Music", fmtMusic(a.music), fmtMusic(b.music));
  add("hookText.on", "Hook text", a.hookText.on ? "On" : "Off", b.hookText.on ? "On" : "Off");
  add("hookText.position", "Hook text position", a.hookText.position, b.hookText.position);
  add("hookText.durationS", "Hook text shows for", fmtS(a.hookText.durationS), fmtS(b.hookText.durationS));
  add("hookText.font", "Text font", HOOK_FONT_LABEL[a.hookText.font] ?? "Classic", HOOK_FONT_LABEL[b.hookText.font] ?? "Classic");
  add("fit", "Framing", a.fit === "fill" ? "Fill (crop)" : "Fit (blurred edges)", b.fit === "fill" ? "Fill (crop)" : "Fit (blurred edges)");
  return out;
}
