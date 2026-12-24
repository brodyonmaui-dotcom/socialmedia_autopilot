/**
 * The hard rules every cloud edit must pass (docs/editing-style.md is the human version; keep the two in step). Pure:
 * the session script runs them before rendering and the server runs the same ones again on hand-in, so an edit that
 * breaks a rule can't reach Review. Taste stays in the style guide; only what a machine can check lives here.
 */
import { captionLines, EDL_CAPTIONS, EDL_LIMITS, outputDuration, textLayout, typedBy, type Edl, type EdlText } from "./edl.js";

/** "montage" = a trading edit: him at the screens and the charts, cut to a sound (a quote, then the drop), nobody talking. */
export const CLOUD_TEMPLATES = ["gym-edit", "day-breakdown", "split-breakdown", "talking", "montage"] as const;
export type CloudTemplate = (typeof CLOUD_TEMPLATES)[number];
export const isCloudTemplate = (v: unknown): v is CloudTemplate => (CLOUD_TEMPLATES as readonly unknown[]).includes(v);
export const CLOUD_VIDEO_TYPES = ["workout", "physique", "yap", "trading"] as const;
export type CloudVideoType = (typeof CLOUD_VIDEO_TYPES)[number];
export const isCloudVideoType = (v: unknown): v is CloudVideoType => (CLOUD_VIDEO_TYPES as readonly unknown[]).includes(v);

/** The signature look: one font per kind of video, white text (black only on a white pill), real sound always in the mix. */
export const CLOUD_LOOK = {
  /** Gym: Instagram's own plain text (he sent the first font back, 2026-12-22). Talking: the font of the captions he liked. */
  font: { gym: "clean", talking: "classic" },
  colors: ["#FFFFFF", "#000000"],
  /** Gym videos: every word ends above this share of the height, clear of his waist (2026-12-22). */
  gymTextBottom: 0.5,
  minOriginalVolume: 0.05,
  maxVoiceBed: 0.15,
} as const;

/** Gym videos with a song: how much of what you hear is the gym. His words: "about 30%"; at 35% he called one a bit too loud. Down to askedMin when he wants the song alone up front. */
export const GYM_SOUND = { share: 0.3, min: 0.25, max: 0.4, askedMin: 0.05 } as const;
/**
 * The two volumes that give that share, from how loud each really is (LUFS). A volume is only a factor: a quiet song at
 * 0.7 still lost to a loud gym at 0.3, which is what he heard in the first two. The louder one stays at 1.
 */
export function mixVolumes(gymLufs: number, songLufs: number, share: number = GYM_SOUND.share): { gym: number; song: number } {
  if (!Number.isFinite(songLufs)) return { gym: 1, song: 1 };
  if (!Number.isFinite(gymLufs)) return { gym: CLOUD_LOOK.minOriginalVolume, song: 1 }; // a silent clip
  const songOverGym = 10 ** ((20 * Math.log10((1 - share) / share) - (songLufs - gymLufs)) / 20);
  const r = (n: number) => Math.max(CLOUD_LOOK.minOriginalVolume, Math.round(n * 1000) / 1000);
  return songOverGym >= 1 ? { gym: r(1 / songOverGym), song: 1 } : { gym: 1, song: r(songOverGym) };
}

/** The load on the bar, as a number or in words ("225", "100 kg", "two plates"). He talks about reps, never the weight (2026-12-22). */
export const mentionsWeight = (t: string): boolean =>
  /(?:\b\d+(?:[.,]\d+)?|\b(?:one|two|three|four|five|six))\s*-?\s*(?:lbs?|pounds?|kgs?|kilos?|plates?)\b/i.test(t) ||
  /(?<![\d:./]|\bday |\bweek )\b[1-9]\d{2}\b(?!\s*(?:reps?|days?|steps?|cal|calories|sec|seconds|min|minutes)\b|[\d:/%])/i.test(t);

/** Every caption ends in hashtags: two he approved had none (2026-12-23). Three to five works on Instagram and TikTok. */
export const CAPTION_TAGS = { min: 3, max: 5 } as const;
/** What's wrong with the hashtags of a caption, or null. */
export function hashtagProblem(caption: string): string | null {
  const all = caption.match(/(?:^|\s)#[\p{L}\p{N}_]+/gu) ?? [];
  const last = /(?:^|\s)#[\p{L}\p{N}_]+$/u.test(caption.trim());
  if (all.length >= CAPTION_TAGS.min && all.length <= CAPTION_TAGS.max && last) return null;
  return `end it with ${CAPTION_TAGS.min} to ${CAPTION_TAGS.max} hashtags${all.length ? ` (it has ${all.length}${last ? "" : ", and not at the end"})` : ""}`;
}

interface FormatRule {
  label: string;
  /** Length of the finished video, seconds. */
  length: [number, number];
  clips: [number, number];
  /** How far length and cuts may go when he asked for this very video. */
  asked?: { maxS: number; clips: number; texts?: number };
  /** Shortest cut on screen, seconds. */
  minCutS: number;
  /** What it's made from. */
  types: readonly CloudVideoType[];
  maxTexts: number;
  /** A text must be on screen from the first frame. */
  titleFirst: boolean;
}
export const CLOUD_FORMATS: Record<CloudTemplate, FormatRule> = {
  "gym-edit": { label: "Gym edit", length: [7, 20], clips: [1, 2], asked: { maxS: 60, clips: 12, texts: 2 }, minCutS: 2, types: ["workout", "physique"], maxTexts: 1, titleFirst: false },
  "day-breakdown": { label: "Day breakdown", length: [20, 65], clips: [4, 12], asked: { maxS: 90, clips: 20 }, minCutS: 2, types: ["workout"], maxTexts: 16, titleFirst: true },
  "split-breakdown": { label: "Split breakdown", length: [18, 45], clips: [6, 30], asked: { maxS: 60, clips: 40 }, minCutS: 0.9, types: ["workout"], maxTexts: 40, titleFirst: true },
  talking: { label: "Talking", length: [8, 90], clips: [1, 15], minCutS: 2, types: ["yap", "trading"], maxTexts: 2, titleFirst: false },
  montage: { label: "Trading edit", length: [7, 40], clips: [1, 12], asked: { maxS: 60, clips: 20 }, minCutS: 0.9, types: ["trading"], maxTexts: 1, titleFirst: false },
};

/**
 * How a talking video may be cut (his words, 2026-12-22: normal pauses of about a second stay; only a silence over 2 s
 * goes). A cut leaves about 0.25 s of air on both sides, so whatever comes out is at least this long; it may also be a
 * whole false start or detour. TOUCH = two pieces that follow on, which is only a change of framing.
 */
export const TALKING_CUT = { minSkipS: 1.5, touchS: 0.05, calmS: 8 } as const;

/** Trading days (his own finished one, 94 s, is face, then the chart he films while explaining, then face): a few takes in one video. */
export const TRADING_TALK = { takesMax: 6, maxS: 120 } as const;
/** Pictures over his voice: calm, never a flash; more than this share of the video and he's hardly in it. */
export const COVER = { minS: 2, shareMax: 0.8 } as const;

export interface CloudEditPlan {
  template: CloudTemplate;
  videoType: CloudVideoType;
  edl: Edl;
}
export interface RuleReport {
  errors: string[];
  warnings: string[];
}

const words = (t: string) => t.split(/\s+/).filter(Boolean).length;
/** Seconds a text needs to be read once: 0.8 s to notice it plus about 4 words a second. */
export const readTimeS = (text: string): number => Math.round((0.8 + words(text) / 4) * 100) / 100;
const s1 = (n: number) => `${Math.round(n * 10) / 10} s`;
const short = (t: string) => `"${t.replace(/\s+/g, " ").slice(0, 30)}"`;

const box = (t: EdlText) => {
  const l = textLayout(t);
  const half = (l.lines.length * l.lineH) / 2 / EDL_LIMITS.height;
  return { top: l.y - half, bottom: l.y + half };
};

/**
 * Checks a plan. `durations` = the length of each source clip (seconds) when known. Errors stop the edit; warnings
 * are for the editor to weigh. `asked` = he asked for this very video (a request or a redo): his words win over taste, so
 * it may run longer and put words where he wants them.
 */
export function checkCloudEdit(p: CloudEditPlan, durations: ReadonlyMap<string, number> = new Map(), o: { asked?: boolean } = {}): RuleReport {
  const errors: string[] = [];
  const warnings: string[] = [];
  const { edl } = p;
  const f = CLOUD_FORMATS[p.template];
  const talking = p.template === "talking";
  /** Lifting on screen: no weights, words above the waist, the gym under the song. */
  const gym = !talking && p.template !== "montage";
  if (!f.types.includes(p.videoType)) errors.push(`${f.label} is for ${f.types.map((t) => t[0]!.toUpperCase() + t.slice(1)).join(" and ")} ${talking ? "takes" : "clips"}.`);

  const total = outputDuration(edl);
  const maxS = talking && p.videoType === "trading" ? TRADING_TALK.maxS : o.asked && f.asked ? f.asked.maxS : f.length[1];
  const maxClips = o.asked && f.asked ? f.asked.clips : f.clips[1];
  if (total < f.length[0] || total > maxS) errors.push(`${f.label} runs ${f.length[0]} to ${maxS} s; this one is ${s1(total)}.`);
  if (edl.clips.length < f.clips[0] || edl.clips.length > maxClips) errors.push(`${f.label} takes ${f.clips[0]} to ${maxClips} cuts; this one has ${edl.clips.length}.`);

  // Cuts: long enough to see, real speed, inside the file, no footage shown twice.
  edl.clips.forEach((c, i) => {
    const d = (c.outS - c.inS) / c.speed;
    if (d < f.minCutS - 0.001) errors.push(`Cut ${i + 1} is ${s1(d)}; the shortest here is ${f.minCutS} s.`);
    if (talking && c.speed !== 1) errors.push(`Cut ${i + 1}: speech stays at real speed.`);
    else if (c.speed !== 1 && p.template === "gym-edit") errors.push(`Cut ${i + 1}: reps stay at real speed.`);
    else if (c.speed !== 1) warnings.push(`Cut ${i + 1} is at ${c.speed}x; real speed is the default.`);
    const len = durations.get(c.mediaId);
    if (len != null && c.outS > len + 0.05) errors.push(`Cut ${i + 1} ends at ${s1(c.outS)} but the clip is ${s1(len)} long.`);
    for (let j = 0; j < i; j++) {
      const o = edl.clips[j]!;
      if (o.mediaId === c.mediaId && Math.min(o.outS, c.outS) - Math.max(o.inS, c.inS) > 0.1) errors.push(`Cuts ${j + 1} and ${i + 1} show the same footage.`);
    }
  });
  if (talking) {
    const takes = new Set(edl.clips.map((c) => c.mediaId)).size;
    if (p.videoType === "trading" && takes > TRADING_TALK.takesMax) errors.push(`A trading video takes at most ${TRADING_TALK.takesMax} takes; this one has ${takes}.`);
    else if (p.videoType !== "trading" && takes > 1) errors.push("A talking video comes from one take. To show something else while he talks, use covers.");
    if (edl.clips.some((c, i) => edl.clips.slice(0, i).some((o) => o.mediaId === c.mediaId && c.inS < o.outS - 0.001))) errors.push("A talking video keeps what was said in the order it was said.");
    // What comes out between two pieces of the same take; another take is a change of scene, not a jump.
    const skips = edl.clips.slice(1).map((c, i) => (c.mediaId === edl.clips[i]!.mediaId ? c.inS - edl.clips[i]!.outS : 0));
    skips.forEach((s, i) => {
      if (s > TALKING_CUT.touchS && s < TALKING_CUT.minSkipS - 0.001) errors.push(`Between cuts ${i + 1} and ${i + 2} only ${s1(s)} comes out. Leave normal pauses in: cut silences over 2 s (keep about 0.25 s of air on each side) or a whole false start.`);
    });
    const jumps = skips.filter((s) => s > TALKING_CUT.touchS).length;
    if (jumps > Math.ceil(total / TALKING_CUT.calmS)) warnings.push(`${jumps} jumps in ${s1(total)} feels chopped. Keep only the ones it needs.`);
    if (edl.audio !== "voice") errors.push('Set audio to "voice" on a talking video.');
  }
  const covers = edl.covers ?? [];
  if (covers.length && !talking) errors.push("Covers are for talking videos. Anything else is cut from its clips.");
  covers.forEach((c, i) => {
    const d = c.endS - c.startS;
    if (d < COVER.minS - 0.001) errors.push(`Cover ${i + 1} is up for ${s1(d)}; at least ${COVER.minS} s, or it flashes by.`);
    const len = durations.get(c.mediaId);
    const from = c.inS;
    const twice = (o: { mediaId: string; inS: number }, end: number) => o.mediaId === c.mediaId && Math.min(end, from + d) - Math.max(o.inS, from) > 0.1;
    if (edl.clips.some((o) => twice(o, o.outS)) || covers.slice(0, i).some((o) => twice(o, o.inS + o.endS - o.startS))) errors.push(`Cover ${i + 1} shows footage that's already in this video.`);
    if (len != null && c.inS + d > len + 0.05) errors.push(`Cover ${i + 1} needs its clip up to ${s1(c.inS + d)}, but that clip is ${s1(len)} long.`);
    if (i > 0 && c.startS - covers[i - 1]!.endS > 0.001 && c.startS - covers[i - 1]!.endS < 1) errors.push(`Between covers ${i} and ${i + 1} his face is back for less than a second. Let them touch, or leave him longer.`);
  });
  const covered = covers.reduce((n, c) => n + c.endS - c.startS, 0);
  if (covered > COVER.shareMax * total) warnings.push(`Something else is on screen for ${Math.round((covered / total) * 100)}% of the video. Let him be seen, at least at the start and the end.`);
  else if (covers[0] && covers[0].startS < 1) warnings.push("It doesn't open on him. His own ones do.");
  if (p.template === "split-breakdown" && new Set(edl.clips.map((c) => c.mediaId)).size < 4) errors.push("A split breakdown needs at least 4 different clips.");
  // His own finished log is one file with the whole day in it; he may ask for words or another song on that.
  if (p.template === "day-breakdown" && !o.asked && new Set(edl.clips.map((c) => c.mediaId)).size < 3) errors.push("A day breakdown needs at least 3 different clips.");

  // Words on screen: one look, readable, inside the safe area, never on top of each other.
  const maxTexts = (o.asked && f.asked?.texts) || f.maxTexts;
  if (edl.texts.length > maxTexts) errors.push(`${f.label} takes at most ${maxTexts} text${maxTexts === 1 ? "" : "s"}; this one has ${edl.texts.length}.`);
  if (f.titleFirst && !edl.texts.some((t) => t.startS <= 0.1)) errors.push(`${f.label} opens with its title on the first frame.`);
  const font = CLOUD_LOOK.font[talking ? "talking" : "gym"];
  if (p.template === "gym-edit") {
    // Where the picture changes: a joke in two parts ("same mf 2 minutes later:") may bring its second line there.
    let end = 0;
    const cuts = edl.clips.map((c) => (end += (c.outS - c.inS) / c.speed));
    for (const t of edl.texts) {
      // "Haphazardly popping on screen" and "off-centered and partially covering my head" (2026-12-23).
      const taste = o.asked ? warnings : errors;
      if (t.startS > 0.1 && !(o.asked && cuts.some((c) => Math.abs(c - t.startS) < 0.06))) taste.push(`Text ${short(t.text)} pops up at ${s1(t.startS)}. In a gym edit words are there from the first frame, or not at all.`);
      if (Math.abs((t.x ?? 0.5) - 0.5) > 0.02 || (t.align ?? "center") !== "center") taste.push(`Text ${short(t.text)} is off center. Center it, clear of his head.`);
    }
  }
  edl.texts.forEach((t, i) => {
    if ((t.font ?? "classic") !== font) errors.push(`Text ${short(t.text)}: the font here is always ${font}.`);
    if (gym && mentionsWeight(t.text)) errors.push(`Text ${short(t.text)}: never the weight. Say the reps, or "to failure".`);
    if (!(CLOUD_LOOK.colors as readonly string[]).includes(t.color ?? "#FFFFFF")) errors.push(`Text ${short(t.text)}: text is white (black only on a white pill).`);
    if (t.bg === "outline") errors.push(`Text ${short(t.text)}: no outlined text.`);
    if (/!/.test(t.text)) errors.push(`Text ${short(t.text)}: no exclamation marks on screen.`);
    const letters = t.text.replace(/[^A-Za-z]/g, "");
    if (letters.length > 6 && letters === letters.toUpperCase()) errors.push(`Text ${short(t.text)}: no all-caps text.`);
    const need = readTimeS(t.text);
    // A running tally line or a split's header may flash by; everything else must be readable once.
    if (p.template !== "split-breakdown" && t.endS - t.startS < need - 0.05) errors.push(`Text ${short(t.text)} is up ${s1(t.endS - t.startS)}; it needs ${s1(need)} to read.`);
    if (t.endS - typedBy(t) < 0.8 && t.reveal) errors.push(`Text ${short(t.text)} is still being typed at ${s1(typedBy(t))} and gone at ${s1(t.endS)}. Leave it standing at least 0.8 s.`);
    const b = box(t);
    if (b.top < EDL_LIMITS.topMargin - 0.005 || b.bottom > 1 - EDL_LIMITS.bottomMargin + 0.05) errors.push(`Text ${short(t.text)} sits under the app's buttons. Keep all of it between ${EDL_LIMITS.topMargin} and 0.83 of the height.`);
    else if (gym && b.bottom > CLOUD_LOOK.gymTextBottom) errors.push(`Text ${short(t.text)} hangs at waist height. In gym videos all words stay in the upper half (it ends at ${Math.round(b.bottom * 100) / 100}).`);
    for (let j = 0; j < i; j++) {
      const o = edl.texts[j]!;
      const ob = box(o);
      if (Math.min(o.endS, t.endS) - Math.max(o.startS, t.startS) > 0.05 && Math.min(ob.bottom, b.bottom) - Math.max(ob.top, b.top) > 0.003) errors.push(`Texts ${short(o.text)} and ${short(t.text)} overlap.`);
    }
  });

  if (edl.captions) {
    if (!talking) errors.push("Word-by-word captions are for talking videos.");
    const y = edl.captions.y ?? EDL_CAPTIONS.y;
    const half = (EDL_CAPTIONS.size * EDL_LIMITS.width * 1.3) / 2 / EDL_LIMITS.height;
    if (y - half < EDL_LIMITS.topMargin || y + half > 1 - EDL_LIMITS.bottomMargin + 0.05) errors.push(`The captions sit under the app's buttons. Keep them between ${EDL_LIMITS.topMargin} and 0.83 of the height.`);
    const lines = captionLines(edl.captions);
    for (const t of edl.texts) {
      const b = box(t);
      if (b.top < y + half && b.bottom > y - half && lines.some((l) => Math.min(l.endS, t.endS) - Math.max(l.startS, t.startS) > 0.05)) errors.push(`Text ${short(t.text)} is on top of the captions.`);
    }
  }

  // Sound: his real sound is always there. The song leads in a gym video and stays under his voice in a talking one.
  if (edl.originalVolume < CLOUD_LOOK.minOriginalVolume) errors.push(`Keep the real sound in: originalVolume at least ${CLOUD_LOOK.minOriginalVolume}.`);
  if (talking && edl.sound && edl.sound.volume > CLOUD_LOOK.maxVoiceBed) errors.push(`The music is too loud here: at most ${CLOUD_LOOK.maxVoiceBed}.`);
  if (p.template === "montage" && !edl.sound) errors.push("A trading edit is cut to a sound: pick one.");
  if (p.template === "montage" && edl.originalVolume > CLOUD_LOOK.maxVoiceBed) errors.push(`The sound carries a trading edit: originalVolume at most ${CLOUD_LOOK.maxVoiceBed}.`);
  if (gym && edl.sound && edl.audio !== "gym") errors.push('Set audio to "gym" when there\'s a song, so grunts and plates don\'t jump over it.');
  if (edl.coverS == null) errors.push("Pick a cover frame (coverS).");
  if (edl.fit === "fit") warnings.push("Blurred side bars: only for a clip filmed sideways.");
  return { errors: [...new Set(errors)], warnings: [...new Set(warnings)] };
}
