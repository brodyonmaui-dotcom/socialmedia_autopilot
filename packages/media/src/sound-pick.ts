/**
 * "Any sound" for an edit (pure). Until 2026-12-08 the auto-edit job took a seeded random pick from every sound, so the
 * same song could come back edit after edit, and a short sound looped under a long edit. Here:
 *  1. Fit: sounds at least `needS` long (or of unknown length) first; a shorter one loops, so only when nothing fits.
 *  2. Rotation: never the sound used last while another is available; unused sounds first, then the least recently
 *     used (`recent` = the sound ids of recent edits, newest first, Studio's included).
 *  3. The template's need, as a lean among equally fresh sounds: a measured drop (gym edit), a beat grid (montage).
 *  4. A seeded pick among what's left within a small margin, so a redo can land on another equally good sound.
 */
import { seededRandom } from "./edit-hooks.js";
import { DAY_BREAKDOWN, GYM_EDIT } from "./templates.js";

export interface SoundOption {
  id: string;
  /** Seconds; null = unknown. */
  durationS: number | null;
  /** A drop was measured (drop.ts); null = not measured yet. */
  hasDrop: boolean | null;
  /** Beats in its cached grid; null = not measured yet. */
  beats: number | null;
}

export interface SoundPickInput {
  sounds: readonly SoundOption[];
  recent: readonly string[];
  /** About how long the edit runs; null = don't filter on length. */
  needS?: number | null;
  want?: "drop" | "beats" | null;
  seed: number;
}

/** Below this many sounds, the rotation still spreads freshness over at least this many recent uses. */
const ROTATION_SPAN_MIN = 3;
const NEED_BONUS = 0.25;
const TIE = 0.1;

export function pickSound(input: SoundPickInput): string | null {
  if (!input.sounds.length) return null;
  const sorted = [...input.sounds].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  const need = input.needS ?? null;
  const fits = need == null ? sorted : sorted.filter((x) => x.durationS == null || x.durationS + 1e-6 >= need);
  let pool = fits.length ? fits : sorted;
  const last = input.recent[0];
  if (last && pool.length > 1 && pool.some((x) => x.id !== last)) pool = pool.filter((x) => x.id !== last);
  const at = new Map<string, number>();
  input.recent.forEach((id, i) => {
    if (!at.has(id)) at.set(id, i);
  });
  const span = Math.max(ROTATION_SPAN_MIN, pool.length);
  const score = (x: SoundOption): number => {
    const i = at.get(x.id);
    const fresh = i == null ? 1 : Math.min(1, i / span);
    const meets = input.want === "drop" ? x.hasDrop === true : input.want === "beats" ? (x.beats ?? 0) >= 4 : false;
    return fresh + (meets ? NEED_BONUS : 0);
  };
  const best = Math.max(...pool.map(score));
  const top = pool.filter((x) => score(x) >= best - TIE - 1e-9);
  return top[Math.floor(seededRandom(input.seed ^ 0x5eed)() * top.length)]!.id;
}

/**
 * What an edit of this template needs from its bed: about how long it runs (its shortest usual length; a shorter
 * sound loops) and the musical feature it uses. Talking takes: none (the voice leads; the bed sits under it).
 */
export function soundNeedFor(template: string, o: { beatSync?: boolean } = {}): Pick<SoundPickInput, "needS" | "want"> {
  if (template === "gym-edit") return { needS: GYM_EDIT.lengthS[1], want: "drop" };
  if (template === "day-breakdown") return { needS: DAY_BREAKDOWN.lengthS[0], want: null };
  if (template === "split-breakdown") return { needS: 25, want: null };
  if (template === "montage") return { needS: null, want: o.beatSync ? "beats" : null };
  return { needS: null, want: null };
}
