/** Pure helpers for /styles (F27 A2): the form ↔ EditStyle mapping, plain-words bounds, small labels. No DB, no React. */
import { HOOK_FONT_LABEL, parseStyle, STYLE_BOUNDS, STYLE_TYPES, type EditStyle, type StyleType } from "@autopilot/media/src/style.js";

export const STYLE_TYPE_LABEL: Record<StyleType, string> = { workout: "Workout", physique: "Physique" };

/** ?type=… → a style type (default workout). */
export function typeFromParam(v: string | string[] | undefined): StyleType {
  const t = Array.isArray(v) ? v[0] : v;
  return (STYLE_TYPES as readonly string[]).includes(t ?? "") ? (t as StyleType) : "workout";
}

const range = (b: { min: number; max: number }, unit: string) => `${b.min} to ${b.max} ${unit}`;
/** Helper text for each bounded field, in plain words (the same numbers parseStyle enforces). */
export const BOUNDS_TEXT = {
  length: range(STYLE_BOUNDS.lengthS, "seconds"),
  shot: range(STYLE_BOUNDS.shotS, "seconds"),
  maxClips: `${STYLE_BOUNDS.maxClips.min} to ${STYLE_BOUNDS.maxClips.max} clips`,
  volume: `${Math.round(STYLE_BOUNDS.volume.min * 100)} to ${Math.round(STYLE_BOUNDS.volume.max * 100)} %`,
  hook: range(STYLE_BOUNDS.hookDurationS, "seconds"),
} as const;

export interface StyleFormValues {
  lengthMin: string;
  lengthMax: string;
  shotMin: string;
  shotMax: string;
  maxClips: string;
  speed: string;
  pick: "action" | "steady";
  fit: "fill" | "fit";
  originalVolumePct: string;
  musicMode: "library" | "in-app" | "none";
  soundId: string;
  musicVolumePct: string;
  beatSync: boolean;
  hookOn: boolean;
  hookPosition: "top" | "center";
  hookDuration: string;
  /** F32 font id for the hook text. */
  hookFont: EditStyle["hookText"]["font"];
}

/** The hook text's fonts for the picker (F32 ids, plain names). */
export const HOOK_FONT_OPTIONS = STYLE_BOUNDS.hookFonts.map((id) => ({ id, label: HOOK_FONT_LABEL[id] }));

const n = (x: number) => String(Number(x.toFixed(2)));
const pct = (x: number) => String(Math.round(x * 100));

/** The form's starting values for a saved style. */
export function formValues(s: EditStyle): StyleFormValues {
  return {
    lengthMin: n(s.lengthS[0]),
    lengthMax: n(s.lengthS[1]),
    shotMin: n(s.shotS[0]),
    shotMax: n(s.shotS[1]),
    maxClips: String(s.maxClips),
    speed: String(s.speed),
    pick: s.pick,
    fit: s.fit,
    originalVolumePct: pct(s.originalVolume),
    musicMode: s.music.mode,
    soundId: s.music.mode === "library" ? (s.music.soundId ?? "") : "",
    musicVolumePct: pct(s.music.mode === "library" ? s.music.volume : 0.8),
    beatSync: s.beatSync,
    hookOn: s.hookText.on,
    hookPosition: s.hookText.position,
    hookDuration: n(s.hookText.durationS),
    hookFont: s.hookText.font ?? "classic",
  };
}

type Get = (key: string) => string | null | undefined;

/** A number field: blank or not a number → null (the caller reports it). */
const num = (v: string | null | undefined): number | null => {
  const t = (v ?? "").trim().replace(",", ".");
  if (!t) return null;
  const x = Number(t);
  return Number.isFinite(x) ? x : null;
};

/** The submitted form → a validated style (bounds checked by parseStyle, in plain words). Never throws. */
export function styleFromForm(type: StyleType, get: Get): { ok: true; style: EditStyle } | { ok: false; error: string } {
  const f = {
    lengthMin: num(get("lengthMin")),
    lengthMax: num(get("lengthMax")),
    shotMin: num(get("shotMin")),
    shotMax: num(get("shotMax")),
    maxClips: num(get("maxClips")),
    speed: num(get("speed")),
    originalVolumePct: num(get("originalVolumePct")),
    musicVolumePct: num(get("musicVolumePct")),
    hookDuration: num(get("hookDuration")),
  };
  if (Object.values(f).some((v) => v === null)) return { ok: false, error: "Fill in every number (a blank or a letter can't be used)." };
  const mode = get("musicMode");
  const sound = (get("soundId") ?? "").trim();
  const music =
    mode === "in-app" ? { mode: "in-app" as const } : mode === "none" ? { mode: "none" as const } : { mode: "library" as const, soundId: sound || null, volume: f.musicVolumePct! / 100 };
  return parseStyle({
    v: 1,
    type,
    lengthS: [f.lengthMin, f.lengthMax],
    shotS: [f.shotMin, f.shotMax],
    beatSync: get("beatSync") === "on",
    pick: get("pick") === "steady" ? "steady" : "action",
    maxClips: f.maxClips,
    speed: f.speed,
    originalVolume: f.originalVolumePct! / 100,
    music,
    hookText: { on: get("hookOn") === "on", position: get("hookPosition") === "center" ? "center" : "top", durationS: f.hookDuration, font: get("hookFont") || "classic" },
    fit: get("fit") === "fit" ? "fit" : "fill",
  });
}

/** Cut-on-the-beat needs a sound from Sounds; say so instead of silently doing nothing. */
export function beatNote(mode: StyleFormValues["musicMode"], beatSync: boolean): string | null {
  return beatSync && mode !== "library" ? "Cutting on the beat needs a sound from Sounds, so it is ignored with this music setting." : null;
}

/** Where the learned proposal is in its life, for the Learn panel. */
export function learnPhase(st: { status: string; acceptedAt?: string } | null): "none" | "working" | "ready" | "used" | "failed" {
  if (!st) return "none";
  if (st.status === "queued" || st.status === "running") return "working";
  if (st.status === "failed") return "failed";
  return st.acceptedAt ? "used" : "ready";
}

/** The top-up number: whole 0..max, else null. */
export function parseTopUp(raw: string | null | undefined, max: number): number | null {
  const t = (raw ?? "").trim();
  return /^\d{1,2}$/.test(t) && Number(t) <= max ? Number(t) : null;
}

export const topUpText = (n: number): string => (n === 0 ? "Off. Edits are only made when you ask." : n === 1 ? "Keeps 1 edit waiting in Review." : `Keeps ${n} edits waiting in Review.`);
