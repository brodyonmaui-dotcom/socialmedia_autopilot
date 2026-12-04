/**
 * Learn a template from examples (F33 additions): 1–5 marked example videos (other creators' videos: never posted,
 * never footage) → measured stats → bounded template parameters (settings template_params.<template>), shown with a
 * diff; the creator accepts them. Pure: the measuring is style-learn.ts measureExample (one motion pass with scdet and
 * a voice-band silence pass, worker side, under the ffmpeg gate); the optional text positions come from Haiku
 * reading frames at the cuts (packages/research frame-text-ai.ts, only with ANTHROPIC_API_KEY).
 *
 * What maps onto what (every value clamped to TEMPLATE_PARAM_BOUNDS):
 *  - gym edit: the examples' length range → lengthS; the longest → capS (never below the spec's 20 s).
 *  - day breakdown: the inner shots' p25–p75 → shotS; the first shot → hookS; the last shot → outroS; the length
 *    range → lengthS; the text heights → titleY (first frame) and labelY (lower texts later on).
 *  - split breakdown: the inner shots' p25–p75 → flashS; the first shot → hookShotS; the last → lastS; the longest →
 *    capS; three inner shots a day → perDayS; text heights → titleY, headerY (upper texts later on), tallyY0.
 *  - talking: nothing measurable changes the kept take (the silence kept stays ≤ 0.3 s).
 */
import { clampTemplateParams, type LearnableTemplate, type TemplateParamsMap } from "./template-settings.js";
import type { AudioCharacter, ExampleMeasurement } from "./style-learn.js";

/** Text blocks Haiku saw in one frame: their vertical centres (0 top … 1 bottom). Never the words. */
export interface FrameTexts {
  t: number;
  ys: number[];
}

export interface TemplateMeasurement {
  examples: number;
  durationS: { min: number; median: number; max: number };
  /** The shots between the first and the last (all of them when a video has fewer than 3). */
  shotS: { p25: number; median: number; p75: number };
  firstShotS: number;
  lastShotS: number;
  shotsPerVideo: number;
  audio: AudioCharacter["kind"];
  /** From the frame reading (null without AI): where text sits. */
  text: { titleY: number | null; upperY: number | null; lowerY: number | null; framesWithText: number; frames: number } | null;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const quantile = (xs: readonly number[], q: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  if (!s.length) return 0;
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s[lo]! + (s[hi]! - s[lo]!) * (pos - lo);
};
const median = (xs: readonly number[]) => quantile(xs, 0.5);

/** The frames worth reading for text (pure): 0.5 s in (the title), then the middle of each shot, at most `max`. */
export function textFrameTimes(m: ExampleMeasurement, max = 8): number[] {
  const pts = [0, ...m.cuts.filter((c) => c > 0.05 && c < m.durationS - 0.05).sort((a, b) => a - b), m.durationS];
  const mids: number[] = [];
  for (let i = 1; i < pts.length; i++) mids.push(r2((pts[i - 1]! + pts[i]!) / 2));
  const rest = mids.slice(1);
  const step = Math.max(1, rest.length / Math.max(1, max - 1));
  const picked = Array.from({ length: Math.min(rest.length, max - 1) }, (_, k) => rest[Math.floor(k * step)]!);
  return [Math.min(0.5, m.durationS / 2), ...picked];
}

/** Pools the examples (pure). `texts` = per example, the frame readings in textFrameTimes order (or null). */
export function templateMeasurement(ms: readonly ExampleMeasurement[], texts?: ReadonlyArray<readonly FrameTexts[] | null> | null): TemplateMeasurement {
  if (!ms.length) throw new Error("templateMeasurement: no examples");
  const durs = ms.map((m) => m.durationS);
  const inner = ms.flatMap((m) => (m.shotLengths.length >= 3 ? m.shotLengths.slice(1, -1) : m.shotLengths));
  const kinds = ms.map((m) => m.audio.kind);
  const kind = (["voice", "music", "mixed", "silent"] as const).map((k) => [k, kinds.filter((x) => x === k).length] as const).sort((a, b) => b[1] - a[1])[0]!;
  const tied = kinds.filter((x) => x === kind[0]).length * 2 === kinds.length && kinds.length > 1;
  let text: TemplateMeasurement["text"] = null;
  const read = (texts ?? []).filter((x): x is readonly FrameTexts[] => !!x);
  if (read.length) {
    const firsts = read.flatMap((fs) => (fs[0] ? fs[0].ys : []));
    const later = read.flatMap((fs) => fs.slice(1).flatMap((f) => f.ys));
    const frames = read.reduce((n, fs) => n + fs.length, 0);
    const withText = read.reduce((n, fs) => n + fs.filter((f) => f.ys.length).length, 0);
    const upper = later.filter((y) => y < 0.4);
    const lower = later.filter((y) => y > 0.55);
    text = {
      titleY: firsts.length ? r2(median(firsts)) : null,
      upperY: upper.length ? r2(median(upper)) : null,
      lowerY: lower.length ? r2(quantile(lower, 0.25)) : null,
      framesWithText: withText,
      frames,
    };
  }
  return {
    examples: ms.length,
    durationS: { min: r2(Math.min(...durs)), median: r2(median(durs)), max: r2(Math.max(...durs)) },
    shotS: { p25: r2(quantile(inner, 0.25)), median: r2(median(inner)), p75: r2(quantile(inner, 0.75)) },
    firstShotS: r2(median(ms.map((m) => m.shotLengths[0] ?? m.durationS))),
    lastShotS: r2(median(ms.map((m) => m.shotLengths[m.shotLengths.length - 1] ?? m.durationS))),
    shotsPerVideo: r2(median(ms.map((m) => m.shotLengths.length))),
    audio: tied ? "mixed" : kind[0],
    text,
  };
}

/** The proposed parameters (pure, always inside the bounds). Fields the examples say nothing about stay as they are. */
export function proposeTemplateParams<T extends LearnableTemplate>(template: T, current: TemplateParamsMap[T], m: TemplateMeasurement): TemplateParamsMap[T] {
  const cur = current as Record<string, unknown>;
  const next: Record<string, unknown> = { ...cur };
  const t = m.text;
  if (template === "gym-edit") {
    next.lengthS = [m.durationS.min, m.durationS.max];
    next.capS = Math.max(Number(cur.capS), Math.ceil(m.durationS.max));
  } else if (template === "day-breakdown") {
    if (m.shotsPerVideo >= 3) {
      next.shotS = [m.shotS.p25, m.shotS.p75];
      next.hookS = m.firstShotS;
      next.outroS = m.lastShotS;
    }
    next.lengthS = [m.durationS.min, m.durationS.max];
    if (t?.titleY != null) next.titleY = t.titleY;
    if (t?.lowerY != null) next.labelY = t.lowerY;
  } else if (template === "split-breakdown") {
    if (m.shotsPerVideo >= 3) {
      next.flashS = [m.shotS.p25, m.shotS.p75];
      next.hookShotS = m.firstShotS;
      next.lastS = m.lastShotS;
      next.perDayS = m.shotS.median * 3;
    }
    next.capS = Math.ceil(m.durationS.max);
    if (t?.titleY != null) next.titleY = t.titleY;
    if (t?.upperY != null) next.headerY = t.upperY;
    if (t?.lowerY != null) next.tallyY0 = t.lowerY;
  }
  return clampTemplateParams(template, next, current);
}
