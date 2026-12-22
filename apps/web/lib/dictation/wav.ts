/** Dictation, the pure side (browser and server): the recording's format, its limits and what happens to the words. */
export const DICTATE_RATE = 16_000;
export const DICTATE_MAX_S = 180;
/** 180 s of 16 kHz mono 16-bit sound, plus the header. */
export const DICTATE_MAX_BYTES = DICTATE_MAX_S * DICTATE_RATE * 2 + 44;

/** Several channels → one. */
export function mixDown(channels: readonly Float32Array[]): Float32Array {
  if (channels.length === 1) return channels[0]!;
  const out = new Float32Array(channels[0]?.length ?? 0);
  for (const c of channels) for (let i = 0; i < out.length; i++) out[i]! += c[i]! / channels.length;
  return out;
}

/** Mono samples (-1..1 at 16 kHz) → a 16-bit WAV file, at most DICTATE_MAX_S long. */
export function encodeWav(samples: Float32Array): ArrayBuffer {
  const n = Math.min(samples.length, DICTATE_MAX_S * DICTATE_RATE);
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const tag = (at: number, s: string) => [...s].forEach((c, i) => v.setUint8(at + i, c.charCodeAt(0)));
  tag(0, "RIFF");
  v.setUint32(4, 36 + n * 2, true);
  tag(8, "WAVEfmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, DICTATE_RATE, true);
  v.setUint32(28, DICTATE_RATE * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  tag(36, "data");
  v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, samples[i]!)) * 32767), true);
  return buf;
}

/** "0:07" */
export const clock = (s: number): string => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

/** Spoken words go after what's already in the box; `cut` = they didn't all fit. */
export function addSpoken(have: string, spoken: string, max: number): { text: string; cut: boolean } {
  const base = have.trimEnd();
  const all = [...(base ? `${base} ${spoken.trim()}` : spoken.trim())];
  return { text: all.slice(0, max).join(""), cut: all.length > max };
}
