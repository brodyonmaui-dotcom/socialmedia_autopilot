import { describe, expect, it } from "vitest";
import { EDL_DUCK_FILTER, EDL_LIMITS, EDL_VOICE_FILTER, edlArgs, parseEdl, type Edl } from "../edl.js";
import { seededRandom } from "../edit-hooks.js";
import {
  bedVolume,
  clampTemplateParams,
  DEFAULT_TALKING_STYLE,
  DEFAULT_TEMPLATE_OPTIONS,
  DEFAULT_TEMPLATE_PARAMS,
  parseTalkingStyle,
  templateParamsDiff,
} from "../template-settings.js";
import { isOverlayCandidate, planDayBreakdown, planDayOverlay, planGymEdit, planTalking, segmentMidpoints, trimDeadAir } from "../templates.js";
import { session, setClip, uuid } from "./template-fixtures.js";

/** F33 additions: kept takes (talking, overlay mode for finished logs), the template parameters, EDL long/voice. */
const A = uuid(1);
const SOUND = uuid(9999);

describe("dead-air trim (talking, overlay)", () => {
  it("cuts the silence at the head and tail down to 0.3 s; nothing in the middle; never below 3 s", () => {
    const sil = [
      { start: 0, end: 2.4 },
      { start: 10, end: 11 },
      { start: 57.2, end: 60 },
    ];
    expect(trimDeadAir(60, sil)).toEqual([2.1, 57.5]);
    expect(trimDeadAir(60, [{ start: 10, end: 11 }])).toEqual([0, 59.95]);
    expect(trimDeadAir(60, sil, 0)).toEqual([2.4, 57.2]);
    expect(trimDeadAir(4, [{ start: 0, end: 3.5 }])).toEqual([0, 3.95]); // would leave under 3 s: the whole take
  });
});

describe("talking template (F33)", () => {
  const take = { mediaId: A, durationS: 75 };
  const sil = [
    { start: 0, end: 1.8 },
    { start: 73, end: 75 },
  ];
  it("golden: the whole take, trimmed, voice polish, a quiet ducked bed 30 dB under; no text by default", () => {
    const style = { ...DEFAULT_TALKING_STYLE, bed: { mode: "library" as const, soundId: null } };
    const { edl, info } = planTalking({ clip: take, silences: sil, style, soundId: SOUND, hook: "Discipline is boring" });
    expect(edl).toEqual({
      v: 1,
      fit: "fill",
      clips: [{ mediaId: A, inS: 1.5, outS: 73.3, speed: 1 }],
      texts: [],
      sound: { soundId: SOUND, offsetS: 0, volume: 0.032 }, // −30 dB, millisecond-rounded by parseEdl
      originalVolume: 1,
      coverS: 1,
      audio: "voice",
    });
    expect(bedVolume(-30)).toBe(0.0316);
    expect(info).toEqual({ template: "talking", title: null, trimmedS: [1.5, 1.7], durationS: 71.8 });
  });

  it("no bed by default; hook only when on; trim off keeps every second; long takes up to 180 s", () => {
    const plain = planTalking({ clip: take, silences: sil, style: DEFAULT_TALKING_STYLE, soundId: SOUND, hook: "x" }).edl;
    expect(plain.sound).toBeNull();
    const hooked = planTalking({ clip: take, silences: sil, style: { ...DEFAULT_TALKING_STYLE, hookText: true }, hook: "Discipline is boring" }).edl;
    expect(hooked.texts).toMatchObject([{ text: "Discipline is boring", startS: 0, endS: 3, style: "bold", font: "classic" }]);
    expect(planTalking({ clip: take, silences: sil, style: { ...DEFAULT_TALKING_STYLE, trim: false } }).edl.clips[0]).toMatchObject({ inS: 0, outS: 74.95 });
    const long = planTalking({ clip: { mediaId: A, durationS: 150 }, silences: [], style: DEFAULT_TALKING_STYLE }).edl;
    expect(long.long).toBe(true);
    expect(parseEdl(long).ok).toBe(true);
    expect("long" in plain).toBe(false);
    expect(() => planTalking({ clip: { mediaId: A, durationS: 200 }, silences: [], style: DEFAULT_TALKING_STYLE })).toThrow(/3:20, longer than the 3 minutes/);
  });

  it("style schema: bed −45..−18 dB, a known sound or none", () => {
    expect(parseTalkingStyle({})).toEqual({ ok: true, style: DEFAULT_TALKING_STYLE });
    expect(parseTalkingStyle({ bedDb: -10 })).toEqual({ ok: false, error: "The bed sits 18 to 45 dB under the voice." });
    expect(parseTalkingStyle({ bed: { mode: "library", soundId: "x" } })).toEqual({ ok: false, error: "Pick an ambient sound from Sounds, or none." });
  });
});

describe("EDL long + voice (F33)", () => {
  const base: Edl = { v: 1, fit: "fill", clips: [{ mediaId: A, inS: 0, outS: 120, speed: 1 }], texts: [], sound: null, originalVolume: 1, coverS: null };
  it("over 90 s only when marked long (180 s max); unknown audio refused", () => {
    expect(parseEdl(base)).toEqual({ ok: false, error: "The video can be at most 90 seconds long. Trim it shorter." });
    expect(parseEdl({ ...base, long: true }).ok).toBe(true);
    expect(parseEdl({ ...base, long: true, clips: [{ mediaId: A, inS: 0, outS: 181, speed: 1 }] })).toEqual({ ok: false, error: "The video can be at most 180 seconds long. Trim it shorter." });
    expect(EDL_LIMITS.maxDurationS).toBe(90);
    expect(parseEdl({ ...base, long: true, audio: "music" })).toEqual({ ok: false, error: "The sound treatment couldn't be read." });
  });

  it("voice: highpass + compressor on the take, the bed ducked under it by sidechain", () => {
    const edl: Edl = { ...base, long: true, audio: "voice", sound: { soundId: SOUND, offsetS: 0, volume: 0.0316 } };
    const a = edlArgs(edl, { clipPaths: ["/c.mp4"], soundPath: "/s.m4a", fontPath: "/f.ttf", outPath: "/o.mp4", clipHasAudio: [true] }, { measured: null });
    const g = a[a.indexOf("-filter_complex") + 1]!;
    expect(g).toContain(`[a_cat]volume=1,${EDL_VOICE_FILTER}[a_orig]`);
    expect(g).toContain(`[a_snd][a_key]${EDL_DUCK_FILTER}[a_duck]`);
    expect(g).toContain("[a_voice][a_duck]amix=inputs=2");
    const plain = edlArgs({ ...base, long: true, sound: edl.sound }, { clipPaths: ["/c.mp4"], soundPath: "/s.m4a", fontPath: "/f.ttf", outPath: "/o.mp4", clipHasAudio: [true] }, { measured: null });
    expect(plain[plain.indexOf("-filter_complex") + 1]).not.toContain("sidechaincompress");
  });
});

describe("day breakdown, overlay mode for a finished full log (F33)", () => {
  // A 100 s log: 6 s talking intro, then 4 exercise segments (cuts at 6, 30, 52, 76), voiceover throughout.
  const FPS = 10;
  const r = seededRandom(5);
  const cuts = [6, 30, 52, 76];
  const motion = Array.from({ length: 1000 }, (_, i) => {
    const t = i / FPS;
    if (t < 6) return 0.5 + 0.1 * r();
    const seg = t < 30 ? 6 : t < 52 ? 30 : t < 76 ? 52 : 76;
    const P = t < 30 ? 2 : t < 52 ? 1.6 : 2.2;
    return 4 + 3 * Math.sin((2 * Math.PI * (t - seg)) / P - Math.PI / 2) + 0.3 * (r() - 0.5);
  });
  const clip = { mediaId: A, durationS: 100, motion, luma: motion.map(() => 110), fps: FPS, createdAt: "2026-11-30T15:00:00Z", name: "push day log.mp4", videoType: "workout" as const };
  const frames = segmentMidpoints(100, cuts).map((t, k) => ({ t, activity: k === 0 ? ("other" as const) : ("rep" as const), ...(k === 0 ? {} : { exercise: ["bench-press", "bench-press", "overhead-press", "triceps-pushdown"][k - 1]! }) }));
  const sil = [
    { start: 0, end: 0.9 },
    { start: 98.6, end: 100 },
  ];

  it("golden: the whole video kept (head/tail trimmed, own voiceover, no bed), the title until the first cut, a label per segment", () => {
    expect(segmentMidpoints(100, cuts)).toEqual([3, 18, 41, 64, 88]);
    expect(isOverlayCandidate(100, cuts)).toBe(true);
    expect(isOverlayCandidate(25, cuts)).toBe(false);
    expect(isOverlayCandidate(100, [])).toBe(false);
    const { edl, info } = planDayOverlay({ clip, cuts, silences: sil, segmentFrames: frames, options: DEFAULT_TEMPLATE_OPTIONS["day-breakdown"], seed: 1 });
    expect(edl.clips).toEqual([{ mediaId: A, inS: 0.6, outS: 98.9, speed: 1 }]);
    expect(edl).toMatchObject({ sound: null, originalVolume: 1, long: true });
    expect("audio" in edl).toBe(false); // the voiceover stays exactly as recorded
    expect(edl.texts.map((t) => [t.startS, t.endS, t.y, t.text])).toEqual([
      [0, 5, 0.47, "Push Day"],
      [5.7, 51.4, 0.8, "Bench Press\n2 × 12"],
      [51.7, 75.4, 0.8, "Overhead Press\n1 × 11"],
      [75.7, 98.3, 0.8, "Triceps Pushdown\n1 × 10"],
    ]);
    expect(info).toMatchObject({ template: "day-breakdown", mode: "overlay", title: "Push Day", dayName: "Push", trimmedS: [0.6, 1.1], durationS: 98.3 });
  });

  it("without labels: the day from the file name, no exercise labels; no internal cut → a plain reason", () => {
    const { edl } = planDayOverlay({ clip, cuts, silences: sil, segmentFrames: null, options: DEFAULT_TEMPLATE_OPTIONS["day-breakdown"], seed: 1 });
    expect(edl.texts.map((t) => t.text)).toEqual(["Push Day"]);
    expect(() => planDayOverlay({ clip, cuts: [], silences: sil, options: DEFAULT_TEMPLATE_OPTIONS["day-breakdown"], seed: 1 })).toThrow(/no cuts between exercises/);
  });
});

describe("template parameters (F33): bounded, defaults = the spec, the planners follow them", () => {
  it("clamped to the bounds; ranges sorted; unknown fields keep the current value; diff in plain words", () => {
    expect(clampTemplateParams("split-breakdown", { flashS: [5, 0.1], capS: 500, nope: 1 })).toEqual({ ...DEFAULT_TEMPLATE_PARAMS["split-breakdown"], flashS: [0.6, 3], capS: 60 });
    expect(clampTemplateParams("gym-edit", { minReps: 7.6, maxReps: 4 })).toMatchObject({ minReps: 8, maxReps: 8 });
    expect(clampTemplateParams("talking", { keepSilenceS: 2 })).toEqual({ keepSilenceS: 0.3 });
    expect(templateParamsDiff("day-breakdown", DEFAULT_TEMPLATE_PARAMS["day-breakdown"], { ...DEFAULT_TEMPLATE_PARAMS["day-breakdown"], labelY: 0.75, shotS: [5, 7] })).toEqual([
      { field: "shotS", label: "Shot length", from: "6–8", to: "5–7" },
      { field: "labelY", label: "Label height", from: "0.8", to: "0.75" },
    ]);
  });

  it("a day breakdown with learned parameters: labels at the learned height, shots in the learned range", () => {
    const push = session(1, "2026-11-30T15:00:00Z", ["bench-press", "incline-dumbbell-press", "overhead-press", "lateral-raise", "triceps-pushdown"], 2, { pose: true });
    const { edl } = planDayBreakdown({ clips: push.map((x) => x.clip), options: DEFAULT_TEMPLATE_OPTIONS["day-breakdown"], seed: 1, params: { labelY: 0.75, titleY: 0.3, shotS: [4, 5], lengthS: [20, 60] } });
    expect(edl.texts[0]!.y).toBe(0.3);
    expect(edl.texts.slice(1).every((t) => t.y === 0.75)).toBe(true);
    for (const c of edl.clips.slice(1)) expect(c.outS - c.inS).toBeLessThanOrEqual(5.5 + 1e-6);
    // Learned lengths move the gym edit within 8–20 s, never under the spec's 8 s floor (2026-12-08: a 6 s edit was
    // useless); a range learned below it ends up as short as allowed.
    const g = planGymEdit({ clips: [setClip(50, "squat", "2026-11-30T15:00:00Z", 14).clip], options: DEFAULT_TEMPLATE_OPTIONS["gym-edit"], seed: 1, params: { lengthS: [5, 6], minReps: 3 } });
    const d = g.edl.clips[0]!.outS - g.edl.clips[0]!.inS;
    expect(d).toBeGreaterThanOrEqual(7.5);
    expect(d).toBeLessThanOrEqual(8.5 + 1e-6);
  });
});
