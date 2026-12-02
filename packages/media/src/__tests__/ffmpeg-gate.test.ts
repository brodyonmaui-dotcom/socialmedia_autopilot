import { describe, expect, it } from "vitest";
import { createFfmpegGate, ffmpegConcurrencyFromEnv, withFfmpeg } from "../ffmpeg-gate.js";

/** A fake async fn the test finishes by hand. */
function job(log: string[], name: string) {
  let finish!: () => void;
  const gate = new Promise<void>((r) => (finish = r));
  return {
    finish,
    fn: async () => {
      log.push(`start ${name}`);
      await gate;
      log.push(`end ${name}`);
      return name;
    },
  };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("ffmpeg gate", () => {
  it("concurrency from env: default 1, clamped 1..4, junk = 1", () => {
    expect(ffmpegConcurrencyFromEnv({})).toBe(1);
    expect(ffmpegConcurrencyFromEnv({ FFMPEG_CONCURRENCY: "3" })).toBe(3);
    expect(ffmpegConcurrencyFromEnv({ FFMPEG_CONCURRENCY: "99" })).toBe(4);
    expect(ffmpegConcurrencyFromEnv({ FFMPEG_CONCURRENCY: "0" })).toBe(1);
    expect(ffmpegConcurrencyFromEnv({ FFMPEG_CONCURRENCY: "-2" })).toBe(1);
    expect(ffmpegConcurrencyFromEnv({ FFMPEG_CONCURRENCY: "abc" })).toBe(1);
  });

  it("limit 1: one at a time; waiting ingest work starts before waiting background work; FIFO within a priority", async () => {
    const g = createFfmpegGate(() => 1);
    const log: string[] = [];
    const first = job(log, "bg0");
    const jobs = [job(log, "bg1"), job(log, "in1"), job(log, "bg2"), job(log, "in2")];
    const results = [g.run("background", first.fn), g.run("background", jobs[0]!.fn), g.run("ingest", jobs[1]!.fn), g.run("background", jobs[2]!.fn), g.run("ingest", jobs[3]!.fn)];
    await tick();
    expect(log).toEqual(["start bg0"]); // bg0 was alone, so it started; nothing else runs beside it
    expect(g.stats()).toEqual({ active: 1, waiting: { ingest: 2, background: 2 } });
    first.finish();
    await tick();
    expect(log.slice(-1)).toEqual(["start in1"]);
    jobs[1]!.finish();
    await tick();
    expect(log.slice(-1)).toEqual(["start in2"]);
    jobs[3]!.finish();
    await tick();
    expect(log.slice(-1)).toEqual(["start bg1"]);
    jobs[0]!.finish();
    await tick();
    jobs[2]!.finish();
    expect(await Promise.all(results)).toEqual(["bg0", "bg1", "in1", "bg2", "in2"]);
    expect(log.filter((l) => l.startsWith("start"))).toEqual(["start bg0", "start in1", "start in2", "start bg1", "start bg2"]);
    expect(g.stats()).toEqual({ active: 0, waiting: { ingest: 0, background: 0 } });
  });

  it("limit 2: two run together, never three", async () => {
    const g = createFfmpegGate(() => 2);
    let running = 0;
    let peak = 0;
    const work = () => g.run("ingest", async () => {
      running++;
      peak = Math.max(peak, running);
      await tick();
      running--;
    });
    await Promise.all([work(), work(), work(), work(), work()]);
    expect(peak).toBe(2);
  });

  it("a throwing or rejecting fn frees its slot (no deadlock) and the caller sees the error", async () => {
    const g = createFfmpegGate(() => 1);
    const a = g.run("ingest", async () => {
      throw new Error("boom");
    });
    const b = g.run("background", (() => {
      throw new Error("sync boom");
    }) as () => Promise<never>);
    const c = g.run("background", async () => "ok");
    await expect(a).rejects.toThrow("boom");
    await expect(b).rejects.toThrow("sync boom");
    await expect(c).resolves.toBe("ok");
    expect(g.stats().active).toBe(0);
  });

  it("the shared withFfmpeg passes results through", async () => {
    expect(await withFfmpeg("ingest", async () => 7)).toBe(7);
    expect(await withFfmpeg("background", async () => "x")).toBe("x");
  });
});
