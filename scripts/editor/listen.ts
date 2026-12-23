// What a sound is like, for an editor who can't hear it: how long, how loud, how fast, where it kicks in, whether
// someone talks, and its loudness second by second. The measuring is the app's own (beats.ts, drop.ts); the drawing is pure.
import { analyzeSoundBeats, analyzeSoundDrop, BEAT_SR, decodePcm, energyFrames, measureLoudness, pcmFromS16le, type HeardSound } from "../../packages/media/src/index.js";
import { sh } from "./source.js";
import type { Words } from "./speech.js";

/** Below this the "tempo" of a speech or a drone is a guess (songs measure 0.4 and up). */
export const BPM_SURE = 0.3;
const BARS = "▁▂▃▄▅▆▇█";
const MAX_S = 600;

/** Loudness per second (dB) as one line of bars per 30 s, each with its start time. The loudest second is the full bar. */
export function loudnessLines(dbPerSecond: readonly number[], rangeDb = 24): string[] {
  const top = Math.max(...dbPerSecond);
  const bars = dbPerSecond.map((d) => BARS[Math.max(0, Math.min(BARS.length - 1, Math.round(((d - top) / rangeDb + 1) * (BARS.length - 1))))]!);
  const out: string[] = [];
  for (let i = 0; i < bars.length; i += 30) out.push(`${String(Math.floor(i / 60))}:${String(i % 60).padStart(2, "0")} ${bars.slice(i, i + 30).join("")}`);
  return out;
}

export interface Listened {
  heard: HeardSound;
  curve: string[];
}
export async function listen(file: string, words: Words | null): Promise<Listened> {
  const durationS = Number((await sh("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=duration:format=duration", "-of", "default=nw=1:nk=1", file])).trim().split("\n").map(Number).find((n) => n > 0) ?? NaN);
  if (!(durationS > 0)) throw new Error("There's no sound in that file.");
  const [beats, drop, lufs, pcm] = await Promise.all([
    analyzeSoundBeats(file, { durationS }),
    analyzeSoundDrop(file),
    measureLoudness(file),
    decodePcm(file, MAX_S, 120_000).then(pcmFromS16le),
  ]);
  const said = words?.reduce((a, p) => a + p.w.length, 0);
  return {
    heard: {
      durationS: Math.round(durationS * 100) / 100,
      bpm: beats.confidence >= BPM_SURE && beats.bpm ? Math.round(beats.bpm * 100) / 100 : null,
      dropS: drop.t,
      stepDb: drop.stepDb,
      lufs,
      wpm: said == null ? null : Math.round((said / durationS) * 60),
    },
    curve: loudnessLines([...energyFrames(pcm, BEAT_SR, 1)].map((p) => 10 * Math.log10(p + 1e-10))),
  };
}

/** One sound in one line: what he said it's for, what it's like, what a session wrote. */
export function soundLine(s: Record<string, any>): string {
  const clock = (x: number) => `${Math.floor(x / 60)}:${String(Math.floor(x % 60)).padStart(2, "0")}`;
  const parts = [
    s.use === "any" ? "gym+talking" : s.use === "talk" ? "talking only" : "gym only",
    s.durationS ? clock(s.durationS) : "?s",
    s.bpm ? `${Math.round(s.bpm)} bpm` : "",
    s.dropS != null ? `drop ${s.dropS.toFixed(1)}s` : "",
    s.lufs != null ? `${s.lufs} LUFS` : "",
    s.wpm != null ? `${s.wpm} words/min` : "",
    `used ${s.recentUses}x lately`,
  ];
  return `${s.id} "${s.name}" ${parts.filter(Boolean).join(", ")}${s.his ? ` | HE SAYS: ${s.his}` : ""}${s.line ? ` | ${s.line}` : " | NOT LISTENED TO YET"}`;
}
