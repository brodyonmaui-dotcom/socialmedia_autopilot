import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AutoEditPlanError, chooseCuts, edlCutTimes, planAutoEdit, recordingOrder, type AutoEditClip } from "../autoedit.js";
import { EDL_LIMITS, outputDuration, parseEdl } from "../edl.js";
import { HOOK_BANK, hookFor, seededRandom } from "../edit-hooks.js";
import { DEFAULT_STYLES, type EditStyle } from "../style.js";

/** Golden EDLs: regenerate with UPDATE_GOLDEN=1 after an intended planner change, and review the diff. */
const GOLDEN = new URL("./fixtures/autoedit-golden.json", import.meta.url);
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const SOUND = id(900);

/** A motion profile at 10 fps from a function of time. */
function clip(n: number, durationS: number, motion: (t: number) => number, luma: (t: number) => number = () => 110, over: Partial<AutoEditClip> = {}): AutoEditClip {
  const k = Math.round(durationS * 10);
  return {
    mediaId: id(n),
    durationS,
    motion: Array.from({ length: k }, (_, i) => Math.round(motion(i / 10) * 100) / 100),
    luma: Array.from({ length: k }, (_, i) => Math.round(luma(i / 10) * 100) / 100),
    createdAt: `2026-11-20T10:${String(10 + n).padStart(2, "0")}:00Z`,
    name: `IMG_${1000 + n}.MOV`,
    ...over,
  };
}

/** Five sets: rest, a burst of reps (with a rhythm), rest. Recorded out of id order on purpose. */
const workoutClips = (): AutoEditClip[] =>
  [0, 1, 2, 3, 4].map((k) =>
    clip(k + 1, 24 + k * 4, (t) => (t > 4 + k && t < 14 + k ? 9 + 4 * Math.sin(t * 2.5) : 0.8), undefined, { createdAt: `2026-11-20T10:${String(50 - k * 7).padStart(2, "0")}:00Z` }),
  );
/** 128 BPM from 0.31 s. */
const beats128 = Array.from({ length: 140 }, (_, i) => Math.round((0.31 + (i * 60) / 128) * 1000) / 1000);
/** 20 s: moving except a steady, brighter stretch 7–15 s (the pose). */
const physiqueClip = () => clip(20, 20, (t) => (t >= 7 && t <= 15 ? 0.4 : 7 + Math.sin(t)), (t) => (t >= 9 && t <= 13 ? 160 : 120));

function golden(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const seed of [1, 42, 20261201]) {
    out[`workout-beats-${seed}`] = planAutoEdit({ style: DEFAULT_STYLES.workout, clips: workoutClips(), beats: beats128, soundId: SOUND, hook: hookFor("workout", seed), seed });
    out[`physique-${seed}`] = planAutoEdit({ style: DEFAULT_STYLES.physique, clips: [physiqueClip()], hook: hookFor("physique", seed), seed });
  }
  return out;
}

describe("planAutoEdit: golden EDLs (3 seeds)", () => {
  it("matches the stored plans exactly", () => {
    const now = JSON.parse(JSON.stringify(golden()));
    if (process.env.UPDATE_GOLDEN === "1") {
      mkdirSync(new URL("./fixtures/", import.meta.url), { recursive: true });
      writeFileSync(GOLDEN, `${JSON.stringify(now, null, 1)}\n`);
    }
    expect(existsSync(GOLDEN)).toBe(true);
    expect(now).toEqual(JSON.parse(readFileSync(GOLDEN, "utf8")));
  });

  it("is deterministic for a seed and differs between seeds; every plan passes parseEdl", () => {
    const a = golden();
    expect(golden()).toEqual(a);
    expect(a["workout-beats-1"]).not.toEqual(a["workout-beats-42"]);
    for (const e of Object.values(a)) expect(parseEdl(e).ok).toBe(true);
  });
});

describe("planAutoEdit: workout (action, beat-cut)", () => {
  const edl = planAutoEdit({ style: DEFAULT_STYLES.workout, clips: workoutClips(), beats: beats128, soundId: SOUND, hook: "No ego, just reps", seed: 7 });

  it("every cut (and the end) lands within one frame of a beat of the sound", () => {
    const offset = edl.sound!.offsetS;
    expect(offset).toBe(0.31);
    for (const t of edlCutTimes(edl)) {
      const nearest = beats128.map((b) => b - offset).reduce((x, b) => (Math.abs(b - t) < Math.abs(x - t) ? b : x));
      expect(Math.abs(nearest - t)).toBeLessThanOrEqual(1 / 30 + 1e-9);
    }
  });

  it("length inside 15–30 s, shots inside 1–2.2 s (± a beat), ≤ 8 clips, clips in recording order, inside the reps", () => {
    const D = outputDuration(edl);
    expect(D).toBeGreaterThanOrEqual(15 - 0.5);
    expect(D).toBeLessThanOrEqual(30);
    const beat = 60 / 128;
    for (const c of edl.clips) {
      const d = (c.outS - c.inS) / c.speed;
      expect(d).toBeGreaterThanOrEqual(1 - beat);
      expect(d).toBeLessThanOrEqual(2.2 + beat);
    }
    const used = [...new Set(edl.clips.map((c) => c.mediaId))];
    expect(used.length).toBeLessThanOrEqual(8);
    const order = recordingOrder(workoutClips()).map((c) => c.mediaId);
    expect(used).toEqual(order.filter((m) => used.includes(m)));
    // Most of the edit comes from the high-motion stretch of each set.
    const byId = new Map(workoutClips().map((c) => [c.mediaId, c]));
    const inReps = edl.clips.filter((c) => {
      const k = Number(byId.get(c.mediaId)!.mediaId.slice(-1)) - 1;
      return c.inS >= 4 + k - 0.5 && c.outS <= 14 + k + 0.5;
    }).length;
    expect(inReps / edl.clips.length).toBeGreaterThan(0.75);
  });

  it("hook text on top from 0 for 2.5 s, the sound at the style volume, the clip sound at 0.15, cover on a high-motion frame", () => {
    expect(edl.texts).toEqual([{ text: "No ego, just reps", startS: 0, endS: 2.5, position: "top", style: "bold", font: "classic" }]);
    expect(edl.sound).toMatchObject({ soundId: SOUND, volume: 0.8 });
    expect(edl.originalVolume).toBe(0.15);
    expect(edl.coverS).not.toBeNull();
    expect(edl.fit).toBe("fill");
  });

  it("without beats (or without a sound) shots stay inside shotS and cuts sit on the frame grid", () => {
    const e = planAutoEdit({ style: DEFAULT_STYLES.workout, clips: workoutClips(), beats: beats128, soundId: null, seed: 3 });
    expect(e.sound).toBeNull();
    const cuts = edlCutTimes(e);
    cuts.slice(0, -1).forEach((t, i) => {
      const d = t - (i ? cuts[i - 1]! : 0);
      expect(d).toBeGreaterThanOrEqual(1 - 1e-6);
      expect(d).toBeLessThanOrEqual(2.2 + 1e-6);
      expect(Math.abs(t * 30 - Math.round(t * 30))).toBeLessThan(0.05);
    });
  });

  it("maxClips keeps the liveliest clips", () => {
    const dull = clip(9, 30, () => 0.2, undefined, { createdAt: "2026-11-20T09:00:00Z" });
    const style: EditStyle = { ...DEFAULT_STYLES.workout, maxClips: 3 };
    const e = planAutoEdit({ style, clips: [...workoutClips(), dull], seed: 5 });
    const used = new Set(e.clips.map((c) => c.mediaId));
    expect(used.size).toBeLessThanOrEqual(3);
    expect(used.has(id(9))).toBe(false);
  });

  it("many short shots stay within the EDL limits (≤ 40 pieces, ≤ 10 texts)", () => {
    const style: EditStyle = { ...DEFAULT_STYLES.workout, lengthS: [50, 60], shotS: [0.4, 0.6], maxClips: 12 };
    const many = Array.from({ length: 12 }, (_, i) => clip(i + 30, 40, (t) => 3 + Math.sin(t + i)));
    const e = planAutoEdit({ style, clips: many, seed: 11 });
    expect(e.clips.length).toBeLessThanOrEqual(EDL_LIMITS.maxClips);
    expect(e.texts.length).toBeLessThanOrEqual(EDL_LIMITS.maxTexts);
    expect(parseEdl(e).ok).toBe(true);
  });
});

describe("planAutoEdit: physique (steady)", () => {
  it("picks the steady window (and the best-lit frame as the cover)", () => {
    // The steady stretch is 8 s, so ask for an edit that fits in it (6–7.5 s of 3–6 s shots).
    const style: EditStyle = { ...DEFAULT_STYLES.physique, lengthS: [6, 7.5] };
    for (const seed of [1, 2, 3, 4, 5]) {
      const e = planAutoEdit({ style, clips: [physiqueClip()], seed });
      const D = outputDuration(e);
      expect(D).toBeGreaterThanOrEqual(6 - 1e-6);
      expect(D).toBeLessThanOrEqual(7.5);
      for (const c of e.clips) {
        // Inside the steady stretch, give or take two 0.1 s motion samples at its edges.
        expect(c.inS).toBeGreaterThanOrEqual(7 - 0.25);
        expect(c.outS).toBeLessThanOrEqual(15 + 0.25);
      }
      expect(e.originalVolume).toBe(0);
      // Cover maps back into the bright 9–13 s stretch.
      let t = 0;
      let src = -1;
      for (const c of e.clips) {
        const d = (c.outS - c.inS) / c.speed;
        if (e.coverS! >= t && e.coverS! < t + d) src = c.inS + (e.coverS! - t) * c.speed;
        t += d;
      }
      expect(src).toBeGreaterThanOrEqual(9 - 0.15);
      expect(src).toBeLessThanOrEqual(13 + 0.15);
    }
  });

  it("a short single clip still makes one steady edit; 0.75× speed stretches the output", () => {
    const short = clip(21, 8, () => 1);
    const e = planAutoEdit({ style: DEFAULT_STYLES.physique, clips: [short], seed: 9 });
    expect(outputDuration(e)).toBeGreaterThanOrEqual(5);
    for (const c of e.clips) expect(c.outS).toBeLessThanOrEqual(8);
    const slow = planAutoEdit({ style: { ...DEFAULT_STYLES.physique, speed: 0.75 }, clips: [physiqueClip()], seed: 9 });
    expect(slow.clips.every((c) => c.speed === 0.75)).toBe(true);
    expect(parseEdl(slow).ok).toBe(true);
  });

  it("clips too short for any edit fail in plain words", () => {
    expect(() => planAutoEdit({ style: DEFAULT_STYLES.physique, clips: [clip(22, 2, () => 1)], seed: 1 })).toThrow(AutoEditPlanError);
    expect(() => planAutoEdit({ style: DEFAULT_STYLES.workout, clips: [], seed: 1 })).toThrow(/long enough/);
  });
});

describe("chooseCuts / recordingOrder / hooks", () => {
  it("chooseCuts ends exactly at T and never leaves a sliver", () => {
    const rng = seededRandom(4);
    const cuts = chooseCuts(10, [1, 2], rng);
    expect(cuts[cuts.length - 1]).toBe(10);
    cuts.forEach((c, i) => expect(c - (i ? cuts[i - 1]! : 0)).toBeGreaterThanOrEqual(1 - 1e-6));
  });

  it("recording order: created_at, then the file name (natural), then id", () => {
    const a = clip(1, 5, () => 1, undefined, { createdAt: "2026-11-20T10:00:00Z", name: "IMG_10.MOV" });
    const b = clip(2, 5, () => 1, undefined, { createdAt: "2026-11-20T10:00:00Z", name: "IMG_9.MOV" });
    const c = clip(3, 5, () => 1, undefined, { createdAt: "2026-11-20T09:00:00Z", name: "IMG_99.MOV" });
    expect(recordingOrder([a, b, c]).map((x) => x.mediaId)).toEqual([id(3), id(2), id(1)]);
  });

  it("hookFor: from the type's bank, deterministic, never a recent one; when all were used, the oldest comes back", () => {
    expect(HOOK_BANK.workout).toContain(hookFor("workout", 1));
    expect(hookFor("physique", 5)).toBe(hookFor("physique", 5));
    const recent = HOOK_BANK.workout.slice(0, -1);
    expect(hookFor("workout", 3, recent)).toBe(HOOK_BANK.workout[HOOK_BANK.workout.length - 1]);
    const all = [...HOOK_BANK.physique];
    expect(hookFor("physique", 3, all)).toBe(all[all.length - 1]);
  });
});
