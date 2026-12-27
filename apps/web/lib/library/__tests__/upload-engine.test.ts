import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DirectRefused, FileGone, PutError, ServerError, SignedOut, UploadStopped } from "../direct-upload.js";
import { SHUT_DOWN } from "../shrink/plan.js";
import { CHECK_FAILED, FULL_SIZE_NOW, POLL_MS, UploadEngine, type KeptRow, type StartAsk, type UploadWorld } from "../upload-engine.js";
import { parseKept } from "../upload-kept.js";
import { DEFAULT_CHOICES, PICK_GAVE_UP, type UploadChoices } from "../upload-queue.js";

const YAP: UploadChoices = { ...DEFAULT_CHOICES, videoType: "yap" };
const video = (name: string, size = 1000) => ({ file: new File([new Uint8Array(size)], name, { type: "video/quicktime" }), relPath: "" });
/** A promise that's settled from the outside. */
function later<T>() {
  let ok!: (v: T) => void;
  let no!: (e: unknown) => void;
  const p = new Promise<T>((a, b) => ((ok = a), (no = b)));
  return { p, ok, no };
}
const settle = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

/** Everything outside the queue. By default: nothing is in already, copies are a quarter of the size, uploads work. */
function world(o: { kept?: KeptRow[]; copies?: Record<string, number> } = {}) {
  let n = 0;
  const log: string[] = [];
  const sends: Array<{ id: string; size: number; resume: boolean; signal: AbortSignal; onProgress: (f: number) => void; done: ReturnType<typeof later<string>> }> = [];
  const shrinks: Array<{ name: string; done: ReturnType<typeof later<number | null>>; signal: AbortSignal; onProgress: (f: number) => void }> = [];
  const starts: StartAsk[] = [];
  const server = new Map<string, { status: string; mediaId?: string; error?: string }>();
  const saved: KeptRow[][] = [];
  const said = { why: "" } as never;
  const w = {
    seen: true,
    check: vi.fn(async (files: Array<{ name: string; size: number }>) => files.map((f) => ({ ...f, already: false }) as { name: string; size: number; already: boolean; mediaId?: string })),
    start: vi.fn(async (f: StartAsk) => {
      starts.push(f);
      return { uploadId: `u${++n}`, partSize: 100, direct: f.mode === "direct" } as { uploadId: string; partSize: number; direct: boolean; resumed?: boolean };
    }),
    send: vi.fn((s: Parameters<UploadWorld["send"]>[0]) => {
      const done = later<string>();
      sends.push({ id: s.open.uploadId, size: s.file.size, resume: s.resume, signal: s.signal, onProgress: s.onProgress, done });
      s.signal.addEventListener("abort", () => done.no(new UploadStopped()));
      return done.p;
    }),
    status: vi.fn(async (ids: string[]) => ids.flatMap((id) => (server.has(id) ? [{ id, ...server.get(id)! }] : []))),
    tell: vi.fn(async () => {}),
    abort: vi.fn((id: string) => void log.push(`abort ${id}`)),
    shrink: vi.fn(async (file: File, s: Parameters<UploadWorld["shrink"]>[1]) => {
      const done = later<number | null>();
      shrinks.push({ name: file.name, done, signal: s.signal!, onProgress: s.onProgress! });
      s.signal!.addEventListener("abort", () => done.ok(null));
      const to = await done.p;
      return { copy: to === null ? null : new Blob([new Uint8Array(to)]), again: false, said };
    }),
    sentSize: (f: { size: number }) => f.size,
    keptSmall: vi.fn(async (f: { name: string }) => (o.copies?.[f.name] ? new Blob([new Uint8Array(o.copies[f.name]!)]) : null)),
    dropSmall: vi.fn(async () => {}),
    load: async () => o.kept ?? [],
    save: (rows: KeptRow[]) => void saved.push(rows),
    inView: () => w.seen,
    note: (what: string) => void log.push(what),
  };
  const engine = new UploadEngine(w as unknown as UploadWorld);
  const at = (i = 0) => engine.get().rows[i]!;
  /** Makes the i-th copy this big (null = the original goes). */
  const small = async (i: number, to: number | null) => {
    shrinks[i]!.done.ok(to);
    await settle();
  };
  const sent = async (i: number) => {
    sends[i]!.done.ok("uploaded");
    await settle();
  };
  const broke = async (i: number, err: unknown) => {
    sends[i]!.done.no(err);
    await settle();
  };
  const pick = async (...files: Array<ReturnType<typeof video>>) => {
    await engine.add(files, { choices: YAP, go: true, via: "files" });
    await settle();
  };
  return { w, engine, at, small, sent, broke, pick, sends, shrinks, starts, server, saved, log };
}

beforeEach(() => void vi.useFakeTimers({ now: Date.parse("2026-12-27T10:00:00Z"), toFake: ["setTimeout", "clearTimeout", "Date"] }));
afterEach(() => void vi.useRealTimers());

describe("the upload queue", () => {
  it("picked on the phone: made smaller, sent, looked after until it's in the library", async () => {
    const t = world();
    await t.pick(video("a.mov"));
    expect(t.at()).toMatchObject({ status: "waiting", queued: true, videoType: "yap", role: "raw" });
    t.shrinks[0]!.onProgress(0.5);
    expect(t.at()).toMatchObject({ status: "shrinking", progress: 0.5 });
    await vi.advanceTimersByTimeAsync(60_000);
    t.shrinks[0]!.onProgress(0.75);
    expect(t.at().leftS).toBe(20);
    expect(t.sends).toHaveLength(0);
    await t.small(0, 250);
    expect(t.starts[0]).toMatchObject({ name: "a.mov", size: 250, role: "raw", videoType: "yap", mode: "direct" });
    expect(t.sends[0]).toMatchObject({ id: "u1", size: 250, resume: false });
    t.sends[0]!.onProgress(0.4);
    expect(t.at()).toMatchObject({ status: "uploading", progress: 0.4, size: 250, from: 1000 });
    await t.sent(0);
    expect(t.at()).toMatchObject({ status: "processing" });
    expect(t.w.dropSmall).toHaveBeenCalledWith({ name: "a.mov", size: 1000 });
    expect(t.saved.at(-1)).toMatchObject([{ name: "a.mov", sent: true, uploadId: "u1" }]);
    t.server.set("u1", { status: "done", mediaId: "m1" });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(t.at()).toMatchObject({ status: "done", mediaId: "m1" });
    expect(t.saved.at(-1)).toEqual([]);
  });

  it("the same video picked again: it says so, and nothing starts over", async () => {
    const t = world();
    await t.pick(video("a.mov"));
    await t.pick(video("a.mov"));
    expect(t.engine.get()).toMatchObject({ message: "That video is on the list already." });
    expect(t.engine.get().rows).toHaveLength(1);
    expect(t.shrinks).toHaveLength(1);
    await t.pick(video("a.mov"), video("b.mov"));
    expect(t.engine.get().message).toBeNull();
    expect(t.engine.get().rows.map((r) => r.name)).toEqual(["a.mov", "b.mov"]);
  });

  it("a phone that shut the page down on it twice: the original goes, and it says why", async () => {
    const t = world();
    t.w.shrink.mockResolvedValueOnce({ copy: null, again: false, said: { why: SHUT_DOWN } as never });
    await t.pick(video("a.mov"));
    expect(t.sends[0]).toMatchObject({ size: 1000 });
    expect(t.engine.get().message).toBe(FULL_SIZE_NOW);
  });

  it("one video on the chip and one on its way at a time; what's ready goes first", async () => {
    const t = world();
    await t.pick(video("a.mov"), video("b.mov"), video("c.mov"));
    expect(t.shrinks.map((s) => s.name)).toEqual(["a.mov"]);
    await t.small(0, 100);
    expect(t.shrinks.map((s) => s.name)).toEqual(["a.mov", "b.mov"]); // the next one is made smaller meanwhile
    expect(t.sends).toHaveLength(1);
    await t.small(1, 100);
    expect(t.sends).toHaveLength(1);
    await t.sent(0);
    expect(t.sends[1]!.id).toBe("u2");
    expect(t.at(1).status).toBe("uploading");
  });

  it("what's in already isn't sent again, unless he says so", async () => {
    const t = world();
    t.w.check.mockResolvedValue([{ name: "a.mov", size: 1000, already: true, mediaId: "m0" }]);
    await t.pick(video("a.mov"));
    expect(t.at()).toMatchObject({ status: "already", mediaId: "m0" });
    expect(t.shrinks).toHaveLength(0);
    t.engine.retry(t.at().key, YAP);
    await settle();
    await t.small(0, null);
    expect(t.starts[0]).toMatchObject({ size: 1000 });
  });

  it("couldn't check for repeats: says so and sends it anyway", async () => {
    const t = world();
    t.w.check.mockRejectedValue(new TypeError("Load failed"));
    await t.pick(video("a.mov"));
    expect(t.engine.get().message).toBe(CHECK_FAILED);
    expect(t.at().status).toBe("waiting");
    expect(t.shrinks).toHaveLength(1);
  });

  it("at the computer nothing goes before he presses Upload", async () => {
    const t = world();
    await t.engine.add([video("a.mov")], { choices: DEFAULT_CHOICES, go: false, via: "drop" });
    await settle();
    expect(t.at()).toMatchObject({ status: "waiting" });
    expect(t.at().queued).toBeUndefined();
    expect(t.shrinks).toHaveLength(0);
    t.engine.start(YAP);
    await settle();
    expect(t.shrinks).toHaveLength(1);
    expect(t.at()).toMatchObject({ queued: true, videoType: "yap" });
  });

  it("the same pick twice is one upload; other files are counted, not taken", async () => {
    const t = world();
    await t.pick(video("a.mov"));
    await t.pick(video("a.mov"), { file: new File(["x"], "notes.txt", { type: "text/plain" }), relPath: "" });
    expect(t.engine.get()).toMatchObject({ rows: [{ name: "a.mov" }], ignored: 1 });
  });
});

describe("when something is in the way", () => {
  const going = async () => {
    const t = world();
    await t.pick(video("a.mov"));
    await t.small(0, 250);
    t.sends[0]!.onProgress(0.6);
    return t;
  };

  it("the connection breaks off: it goes on by itself, the same upload, from what storage has", async () => {
    const t = await going();
    await t.broke(0, new PutError("network"));
    expect(t.at()).toMatchObject({ status: "paused", progress: 0.6 });
    expect(t.engine.get().waitingFor).toBe("connection");
    await vi.advanceTimersByTimeAsync(9_000);
    expect(t.sends).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(t.sends[1]).toMatchObject({ id: "u1", resume: true, size: 250 });
    expect(t.starts).toHaveLength(1);
    expect(t.engine.get().waitingFor).toBeNull();
  });
  it("it waits longer each time, and starts over with that once something moved", async () => {
    const t = await going();
    await t.broke(0, new PutError("network"));
    await vi.advanceTimersByTimeAsync(10_000);
    await t.broke(1, new ServerError(503, "Try again."));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.sends).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.sends).toHaveLength(3);
    t.sends[2]!.onProgress(0.7);
    await t.broke(2, new PutError("network"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.sends).toHaveLength(4);
  });
  it("a locked phone: nothing is tried while the page is out of view, coming back does it at once", async () => {
    const t = await going();
    t.w.seen = false;
    await t.broke(0, new PutError("network"));
    await vi.advanceTimersByTimeAsync(3600_000);
    expect(t.sends).toHaveLength(1);
    t.w.seen = true;
    t.engine.wake();
    await settle();
    expect(t.sends).toHaveLength(2);
  });
  it("signed out: says so, and goes on after signing in", async () => {
    const t = await going();
    await t.broke(0, new SignedOut());
    expect(t.engine.get().waitingFor).toBe("sign-in");
    expect(t.at().status).toBe("paused");
    t.engine.wake();
    await settle();
    expect(t.sends[1]).toMatchObject({ id: "u1", resume: true });
  });
  it("the server closed the upload meanwhile: opened anew once, then it's a failure he sees", async () => {
    const t = await going();
    await t.broke(0, new ServerError(409, "This upload is aborted, so it takes no more parts."));
    expect(t.sends[1]).toMatchObject({ id: "u2", resume: false });
    await t.broke(1, new ServerError(409, "This upload is aborted, so it takes no more parts."));
    expect(t.at()).toMatchObject({ status: "failed", error: "This upload is aborted, so it takes no more parts." });
    expect(t.sends).toHaveLength(2);
    t.engine.retry(t.at().key, YAP);
    await settle();
    expect(t.at()).toMatchObject({ status: "uploading", error: undefined });
  });
  it("the file isn't good: the server's words, and the next one goes on", async () => {
    const t = world();
    t.w.start.mockRejectedValueOnce(new ServerError(400, "The file is empty."));
    await t.pick(video("a.mov"), video("b.mov"));
    await t.small(0, 100);
    expect(t.at(0)).toMatchObject({ status: "failed", error: "The file is empty.", queued: false });
    await t.small(1, 100);
    expect(t.at(1).status).toBe("uploading");
  });
  it("storage refuses the browser: over our own server from then on", async () => {
    const t = await going();
    await t.broke(0, new DirectRefused());
    expect(t.log).toContain("abort u1");
    expect(t.starts[1]).toMatchObject({ mode: "proxy" });
    expect(t.engine.get().viaServer).toBe(true);
    expect(t.at().status).toBe("uploading");
  });
  it("the smaller copy can't be read any more: made again once, from the video he picked", async () => {
    const t = await going();
    await t.broke(0, new FileGone());
    expect(t.shrinks).toHaveLength(2);
    await t.small(1, 260);
    expect(t.starts[1]).toMatchObject({ size: 260 });
  });
  it("the picked video itself is gone: he picks it again, and it goes on where it stopped", async () => {
    const t = world();
    await t.pick(video("a.mov"));
    await t.small(0, null);
    t.sends[0]!.onProgress(0.5);
    await t.broke(0, new FileGone());
    expect(t.at()).toMatchObject({ status: "paused", needsFile: true, uploadId: "u1" });
    expect(t.engine.get().waitingFor).toBeNull();
    await t.pick(video("a.mov"));
    await t.small(1, null);
    expect(t.engine.get().rows).toHaveLength(1);
    expect(t.sends[1]).toMatchObject({ id: "u1", resume: true });
  });
  it("Photos hands the same video over in another size: a new upload, not a mix of two", async () => {
    const t = world();
    await t.pick(video("a.mov"));
    await t.small(0, null);
    await t.broke(0, new FileGone());
    await t.pick(video("a.mov", 1004));
    await t.small(1, null);
    expect(t.engine.get().rows).toHaveLength(1);
    expect(t.sends[1]).toMatchObject({ id: "u2", resume: false, size: 1004 });
  });
});

describe("his buttons", () => {
  it("cancel: stops, frees storage, and the next one goes", async () => {
    const t = world();
    await t.pick(video("a.mov"), video("b.mov"));
    await t.small(0, 100);
    await t.small(1, 100);
    t.engine.cancel(t.at(0).key);
    await settle();
    expect(t.at(0)).toMatchObject({ status: "cancelled", queued: false });
    expect(t.log).toContain("abort u1");
    expect(t.at(1).status).toBe("uploading");
    expect(t.saved.at(-1)!.map((r) => r.name)).toEqual(["b.mov"]);
  });
  it("cancelled in the second it was being opened: closed again at once", async () => {
    const t = world();
    const slow = later<{ uploadId: string; partSize: number; direct: boolean }>();
    t.w.start.mockReturnValueOnce(slow.p);
    await t.pick(video("a.mov"));
    await t.small(0, 100);
    t.engine.cancel(t.at().key);
    slow.ok({ uploadId: "u9", partSize: 100, direct: true });
    await settle();
    expect(t.log).toContain("abort u9");
    expect(t.sends).toHaveLength(0);
    expect(t.at().status).toBe("cancelled");
  });
  it("pause and continue", async () => {
    const t = world();
    await t.pick(video("a.mov"));
    await t.small(0, 100);
    t.engine.pause();
    await settle();
    expect(t.at().status).toBe("paused");
    await vi.advanceTimersByTimeAsync(600_000);
    expect(t.sends).toHaveLength(1);
    t.engine.goOn();
    await settle();
    expect(t.sends[1]).toMatchObject({ id: "u1", resume: true });
  });
  it("send it as it is: no waiting for the smaller copy", async () => {
    const t = world();
    await t.pick(video("a.mov"));
    t.shrinks[0]!.onProgress(0.1);
    t.engine.asIs(t.at().key);
    await settle();
    expect(t.starts[0]).toMatchObject({ size: 1000 });
  });
  it("takes a finished one off the list, never one that's on its way", async () => {
    const t = world();
    await t.pick(video("a.mov"));
    t.engine.remove(t.at().key);
    expect(t.engine.get().rows).toHaveLength(1);
    t.engine.cancel(t.at().key);
    t.engine.remove(t.at().key);
    expect(t.engine.get().rows).toHaveLength(0);
  });
});

describe("what Claude should make of it", () => {
  const ASK = { style: "talking", words: "Keep the part about sleep." };
  it("said before it starts: goes along with it", async () => {
    const t = world();
    await t.pick(video("a.mov"));
    expect(await t.engine.ask(t.at().key, ASK)).toBeNull();
    await t.small(0, 100);
    expect(t.starts[0]!.ask).toEqual(ASK);
    expect(t.w.tell).not.toHaveBeenCalled();
  });
  it("said while it goes up, or in the second it's being opened: passed on", async () => {
    const t = world();
    const slow = later<{ uploadId: string; partSize: number; direct: boolean }>();
    t.w.start.mockReturnValueOnce(slow.p);
    await t.pick(video("a.mov"));
    await t.small(0, 100);
    await t.engine.ask(t.at().key, ASK);
    expect(t.w.tell).not.toHaveBeenCalled();
    slow.ok({ uploadId: "u5", partSize: 100, direct: true });
    await settle();
    expect(t.w.tell).toHaveBeenCalledWith("u5", ASK);
    await t.engine.ask(t.at().key, { style: "", words: "Shorter." });
    expect(t.w.tell).toHaveBeenLastCalledWith("u5", { style: "", words: "Shorter." });
    expect(t.at().ask).toEqual({ style: "", words: "Shorter." });
  });
  it("didn't get through: says so and doesn't pretend", async () => {
    const t = world();
    await t.pick(video("a.mov"));
    await t.small(0, 100);
    t.w.tell.mockRejectedValueOnce(new ServerError(400, "There are 60 requests waiting already."));
    expect(await t.engine.ask(t.at().key, ASK)).toBe("There are 60 requests waiting already.");
    t.w.tell.mockRejectedValueOnce(new TypeError("Load failed"));
    expect(await t.engine.ask(t.at().key, ASK)).toMatch(/Try again/);
    expect(t.at().ask).toBeUndefined();
  });
});

describe("after a reload", () => {
  const kept = (name: string, more: Partial<KeptRow> = {}): KeptRow => ({ name, from: 1000, relPath: "", videoType: "yap", role: "raw", sent: false, at: Date.now(), ...more });
  it("what was made smaller already goes on by itself; the rest asks for its video; what's in is looked after", async () => {
    const t = world({ kept: [kept("a.mov", { uploadId: "u1" }), kept("b.mov"), kept("c.mov", { sent: true, uploadId: "u3" })], copies: { "a.mov": 250 } });
    await t.engine.restore();
    await settle();
    expect(t.engine.get().rows.map((r) => [r.name, r.status, r.needsFile ?? false])).toEqual([
      ["a.mov", "uploading", false],
      ["b.mov", "paused", true],
      ["c.mov", "processing", false],
    ]);
    expect(t.starts[0]).toMatchObject({ name: "a.mov", size: 250 }); // the server finds the one that broke off
    t.server.set("u3", { status: "duplicate", mediaId: "m3" });
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(t.at(2)).toMatchObject({ status: "duplicate", mediaId: "m3" });
    await t.pick(video("b.mov"));
    expect(t.engine.get().rows).toHaveLength(3);
    expect(t.at(1).needsFile).toBe(false);
  });
  it("the server found the same video half sent: only the rest goes", async () => {
    const t = world({ kept: [kept("a.mov")], copies: { "a.mov": 250 } });
    t.w.start.mockResolvedValueOnce({ uploadId: "u1", partSize: 100, direct: true, resumed: true });
    await t.engine.restore();
    await settle();
    expect(t.sends[0]).toMatchObject({ id: "u1", resume: true });
  });
  it("only what makes sense is taken back, for a day", () => {
    const now = Date.parse("2026-12-27T10:00:00Z");
    const good = kept("a.mov", { at: now - 3600_000 });
    expect(parseKept(JSON.stringify([good, { ...good, at: now - 24 * 3600_000 }, { ...good, sent: true }, { name: 1 }, null]), now)).toEqual([good]);
    expect(parseKept("nope")).toEqual([]);
    expect(parseKept(null)).toEqual([]);
  });
});

describe("the phone's picker", () => {
  it("nothing came after a long wait: says what to do instead; a quick close is just a close", async () => {
    const t = world();
    t.engine.pickerOpened("photos");
    expect(t.engine.get().picking).toMatchObject({ via: "photos" });
    await vi.advanceTimersByTimeAsync(3_000);
    t.engine.pickerClosed(0);
    expect(t.engine.get()).toMatchObject({ picking: null, message: null });
    t.engine.pickerOpened("photos");
    await vi.advanceTimersByTimeAsync(120_000);
    t.engine.pickerClosed(0);
    expect(t.engine.get()).toMatchObject({ picking: null, message: PICK_GAVE_UP });
  });
});
