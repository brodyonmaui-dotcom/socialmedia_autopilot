import { describe, expect, it, vi } from "vitest";
import { handleDictate } from "../http.js";
import { micError } from "../record.js";
import { addSpoken, clock, DICTATE_MAX_BYTES, DICTATE_MAX_S, DICTATE_RATE, encodeWav, mixDown } from "../wav.js";

const post = (body: BodyInit) => new Request("http://x/app/media/dictate", { method: "POST", body });
const wav = () => encodeWav(new Float32Array(1600).fill(0.5));

describe("the recording", () => {
  it("a WAV the speech container accepts: 16 kHz, mono, 16-bit, clipped at full scale", () => {
    const v = new DataView(encodeWav(new Float32Array([0, 1, -2, 0.5])));
    expect(Buffer.from(v.buffer, 0, 4).toString()).toBe("RIFF");
    expect([v.getUint16(22, true), v.getUint32(24, true), v.getUint16(34, true), v.getUint32(40, true)]).toEqual([1, DICTATE_RATE, 16, 8]);
    expect([44, 46, 48].map((at) => v.getInt16(at, true))).toEqual([0, 32767, -32767]);
  });
  it("never longer than the limit; stereo becomes one channel", () => {
    expect(encodeWav(new Float32Array((DICTATE_MAX_S + 5) * DICTATE_RATE)).byteLength).toBe(DICTATE_MAX_BYTES);
    expect([...mixDown([new Float32Array([1, 0]), new Float32Array([0, 0])])]).toEqual([0.5, 0]);
  });
  it("words go after what's there, and never past the limit", () => {
    expect(addSpoken("", " Fewer cuts. ", 50)).toEqual({ text: "Fewer cuts.", cut: false });
    expect(addSpoken("No text.\n", "Fewer cuts.", 50)).toEqual({ text: "No text. Fewer cuts.", cut: false });
    expect(addSpoken("abc", "defgh", 6)).toEqual({ text: "abc de", cut: true });
    expect(clock(67.9)).toBe("1:07");
  });
  it("says what to do when the microphone is blocked", () => {
    expect(micError("NotAllowedError")).toMatch(/Allow it/);
  });
});

describe("POST /app/media/dictate", () => {
  it("hands the sound to the speech container and gives back the words", async () => {
    const f = vi.fn(async () => Response.json({ text: " fewer cuts " }));
    const r = await handleDictate({ url: "http://speech:1", fetch: f as never }, post(wav()));
    expect([r.status, await r.json()]).toEqual([200, { text: "fewer cuts" }]);
    expect((f.mock.calls[0] as unknown[])[0]).toBe("http://speech:1/transcribe");
  });
  it("refuses an empty, foreign or oversized body without calling it", async () => {
    const f = vi.fn();
    const status = async (b: BodyInit) => (await handleDictate({ url: "http://s", fetch: f as never }, post(b))).status;
    expect([await status(""), await status("x".repeat(100)), await status(new Uint8Array(DICTATE_MAX_BYTES + 1))]).toEqual([400, 400, 413]);
    expect(f).not.toHaveBeenCalled();
  });
  it("speech is down or fails: a plain answer, and the log never holds what was said", async () => {
    const log = vi.fn();
    const down = await handleDictate({ url: "http://s", fetch: (async () => Promise.reject(new TypeError("secret words"))) as never, log }, post(wav()));
    const bad = await handleDictate({ url: "http://s", fetch: (async () => Response.json({ error: "x" }, { status: 500 })) as never, log }, post(wav()));
    expect([down.status, bad.status]).toEqual([502, 502]);
    expect((await down.json()).error).toMatch(/keyboard's microphone/);
    expect(JSON.stringify(log.mock.calls)).not.toContain("secret words");
  });
});
