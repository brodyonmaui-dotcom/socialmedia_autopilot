import { describe, expect, it } from "vitest";
import { DirectRefused, PARTS_IN_FLIGHT, PutError, readBytes, FileGone, sendDirect, ServerError, SIGN_AHEAD, UploadStopped, type DirectDeps, type DirectSession, stallWatch, STALL_AFTER_SLEEP_MS, STALL_MS } from "../direct-upload.js";

/** A fake R2 + server: parts land in `held`; URLs carry the part number and an expiry checked against the fake clock. */
function fake(o: { size: number; partSize: number; ttlS?: number } & Partial<{ failPut: (n: number, call: number) => PutError | null; held: Map<number, number>; stop: () => boolean; reachable: boolean }>) {
  let clock = 1_000_000;
  const held = o.held ?? new Map<number, number>();
  const calls = { sign: [] as number[][], put: [] as number[], complete: 0, list: 0 };
  let inFlight = 0;
  let maxInFlight = 0;
  const putCount = new Map<number, number>();
  const ttlS = o.ttlS ?? 900;
  const d: DirectDeps<{ start: number; end: number }> = {
    async sign(_id, parts) {
      calls.sign.push([...parts]);
      return { urls: parts.map((n) => ({ n, url: `r2://part/${n}?exp=${clock + ttlS * 1000}` })), ttlS };
    },
    async listParts() {
      calls.list++;
      return { partSize: o.partSize, parts: [...held.entries()].sort((a, b) => a[0] - b[0]).map(([n, size]) => ({ n, size })) };
    },
    async put(url, body, onProgress) {
      const n = Number(/part\/(\d+)/.exec(url)![1]);
      const exp = Number(/exp=(\d+)/.exec(url)![1]);
      const c = (putCount.get(n) ?? 0) + 1;
      putCount.set(n, c);
      calls.put.push(n);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
      if (clock > exp) throw new PutError("http", 403);
      const f = o.failPut?.(n, c);
      if (f) throw f;
      onProgress((body.end - body.start) / 2);
      held.set(n, body.end - body.start);
    },
    reachable: async () => o.reachable ?? true,
    async complete() {
      calls.complete++;
      const count = Math.ceil(o.size / o.partSize);
      const missing: number[] = [];
      for (let n = 1; n <= count; n++) {
        const want = n < count ? o.partSize : o.size - o.partSize * (count - 1);
        if (held.get(n) !== want) missing.push(n);
      }
      if (missing.length) throw new ServerError(400, `Parts missing: ${missing.join(", ")}.`);
      return "uploaded";
    },
    read: async (start, end) => ({ start, end }),
    now: () => clock,
    sleep: async () => {},
    shouldStop: o.stop ?? (() => false),
  };
  return { d, held, calls, advance: (ms: number) => (clock += ms), maxInFlight: () => maxInFlight };
}

const session = (succeeded = false): DirectSession => ({ succeeded });

describe("sendDirect (direct-to-R2 engine)", () => {
  it("sends every part, at most 4 in flight, signs ahead in batches, completes once, reports progress to 1", async () => {
    const f = fake({ size: 95, partSize: 10 });
    const seen: number[] = [];
    const s = session();
    expect(await sendDirect(f.d, { uploadId: "u", size: 95, partSize: 10, session: s, onProgress: (p) => seen.push(p) })).toBe("uploaded");
    expect([...f.held.keys()].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(f.maxInFlight()).toBeLessThanOrEqual(PARTS_IN_FLIGHT);
    expect(f.maxInFlight()).toBeGreaterThan(1);
    expect(f.calls.sign.every((b) => b.length <= SIGN_AHEAD)).toBe(true);
    expect(f.calls.sign.length).toBe(2); // 10 parts, 8 per batch: no lane signs on its own
    expect(f.calls.complete).toBe(1);
    expect(seen.at(-1)).toBe(1);
    expect(seen.every((p, i) => i === 0 || p >= 0)).toBe(true);
    expect(s.succeeded).toBe(true);
  });

  it("a URL close to expiry is signed again before use; an expired one (403) is re-signed and retried", async () => {
    // 6 parts, 4 lanes: parts 5 and 6 take their URL after the clock moved, so they must be signed again.
    const f = fake({ size: 60, partSize: 10, ttlS: 200 });
    const orig = f.d.put;
    let first = true;
    f.d.put = async (url, body, p) => {
      if (first) {
        first = false;
        f.advance(150_000); // 50 s left of 200: inside the re-sign margin (half a short life) for the URLs not used yet
      }
      return orig(url, body, p);
    };
    expect(await sendDirect(f.d, { uploadId: "u", size: 60, partSize: 10, session: session() })).toBe("uploaded");
    expect(f.calls.sign.length).toBeGreaterThan(1);
    expect(f.calls.put.length).toBe(6); // re-signed before use, so no 403 round trip

    const g = fake({ size: 20, partSize: 10, ttlS: 1 });
    const put = g.d.put;
    let once = true;
    g.d.put = async (url, body, p) => {
      if (once) {
        once = false;
        g.advance(5_000); // expired by the time it reaches R2
      }
      return put(url, body, p);
    };
    expect(await sendDirect(g.d, { uploadId: "u", size: 20, partSize: 10, session: session(true) })).toBe("uploaded");
  });

  it("R2 refusing the browser before any direct part worked → DirectRefused (the caller falls back to the server route)", async () => {
    const f = fake({ size: 30, partSize: 10, failPut: () => new PutError("network") });
    await expect(sendDirect(f.d, { uploadId: "u", size: 30, partSize: 10, session: session() })).rejects.toBeInstanceOf(DirectRefused);
    expect(f.calls.complete).toBe(0);
  });

  it("a weak signal on the very first part is a pause, not a refusal: the storage isn't reached, or some bytes went out", async () => {
    const off = fake({ size: 30, partSize: 10, reachable: false, failPut: () => new PutError("network") });
    await expect(sendDirect(off.d, { uploadId: "u", size: 30, partSize: 10, session: session() })).rejects.toBeInstanceOf(PutError);

    const weak = fake({ size: 30, partSize: 10 });
    weak.d.put = async (_url, _body, onProgress) => {
      onProgress(3);
      throw new PutError("network");
    };
    await expect(sendDirect(weak.d, { uploadId: "u", size: 30, partSize: 10, session: session() })).rejects.toBeInstanceOf(PutError);
  });

  it("a first part that fails twice and then gets through goes on directly", async () => {
    const f = fake({ size: 30, partSize: 10, failPut: (_n, call) => (call <= 2 ? new PutError("network") : null) });
    expect(await sendDirect(f.d, { uploadId: "u", size: 30, partSize: 10, session: session() })).toBe("uploaded");
  });

  it("after a direct part worked, a network error is a dropped connection: re-sign and retry", async () => {
    const f = fake({ size: 30, partSize: 10, failPut: (n, call) => (n === 2 && call <= 2 ? new PutError("network") : null) });
    expect(await sendDirect(f.d, { uploadId: "u", size: 30, partSize: 10, session: session(true) })).toBe("uploaded");
    expect(f.calls.put.filter((n) => n === 2).length).toBe(3);
  });

  it("gives up after the retries with the last error", async () => {
    const f = fake({ size: 20, partSize: 10, failPut: (n) => (n === 1 ? new PutError("http", 500) : null) });
    await expect(sendDirect(f.d, { uploadId: "u", size: 20, partSize: 10, session: session(true) })).rejects.toMatchObject({ kind: "http", status: 500 });
  });

  it("picked up again on a fresh page: parts are there already, so a dropped connection never means 'refused'", async () => {
    const f = fake({ size: 30, partSize: 10, held: new Map([[1, 10]]), failPut: () => new PutError("network") });
    await expect(sendDirect(f.d, { uploadId: "u", size: 30, partSize: 10, resume: true, session: session() })).rejects.toBeInstanceOf(PutError);
  });

  it("resume: only parts R2 doesn't hold (or holds with the wrong size) are sent", async () => {
    const held = new Map([
      [1, 10],
      [2, 10],
      [3, 4],
    ]);
    const f = fake({ size: 45, partSize: 10, held });
    expect(await sendDirect(f.d, { uploadId: "u", size: 45, partSize: 10, resume: true, session: session(true) })).toBe("uploaded");
    expect(f.calls.put.sort()).toEqual([3, 4, 5]);
  });

  it("resume of one that was finished already (the answer got lost): completes, never fails or closes it", async () => {
    const f = fake({ size: 30, partSize: 10, held: new Map([[1, 10], [2, 10], [3, 10]]) });
    f.d.listParts = async () => {
      throw new ServerError(409, "This upload is uploaded, so it takes no more parts.");
    };
    expect(await sendDirect(f.d, { uploadId: "u", size: 30, partSize: 10, resume: true, session: session(true) })).toBe("uploaded");
    expect(f.calls.put).toEqual([]);
    f.d.complete = async () => {
      throw new ServerError(409, "This upload is aborted.");
    };
    await expect(sendDirect(f.d, { uploadId: "u", size: 30, partSize: 10, resume: true, session: session(true) })).rejects.toMatchObject({ status: 409 });
  });

  it("complete says a part is missing → asks R2, resends exactly those, completes again", async () => {
    const f = fake({ size: 30, partSize: 10 });
    const put = f.d.put;
    f.d.put = async (url, body, p) => {
      await put(url, body, p);
      if (url.includes("part/2")) f.held.delete(2); // R2 lost it (or a stale ETag)
    };
    let resent = false;
    const complete = f.d.complete;
    f.d.complete = async (id) => {
      if (f.calls.complete === 0 && !resent) {
        resent = true;
        f.d.put = put;
      }
      return complete(id);
    };
    expect(await sendDirect(f.d, { uploadId: "u", size: 30, partSize: 10, session: session(true) })).toBe("uploaded");
    expect(f.calls.complete).toBe(2);
    expect(f.calls.put.filter((n) => n === 2).length).toBe(2);
  });

  it("pause / cancel stops it with UploadStopped and never completes", async () => {
    let stop = false;
    const f = fake({ size: 50, partSize: 10, stop: () => stop });
    const put = f.d.put;
    f.d.put = async (url, body, p) => {
      stop = true;
      return put(url, body, p);
    };
    await expect(sendDirect(f.d, { uploadId: "u", size: 50, partSize: 10, session: session(true) })).rejects.toBeInstanceOf(UploadStopped);
    expect(f.calls.complete).toBe(0);
  });
});

describe("reading a part before it is sent", () => {
  const file = (reads: Array<number | Error>) => {
    let i = 0;
    return { slice: () => ({ arrayBuffer: async () => { const r = reads[Math.min(i++, reads.length - 1)]!; if (r instanceof Error) throw r; return new ArrayBuffer(r); } }) } as unknown as Blob;
  };
  const nap = (waits: number[]) => async (ms: number) => void waits.push(ms);

  it("hands over exactly the bytes asked for", async () => {
    const waits: number[] = [];
    expect((await readBytes(new Blob(["abcdefgh"]), 2, 5, nap(waits))).byteLength).toBe(3);
    expect(waits).toEqual([]);
  });
  it("an empty or short answer, or an error, is asked again: never sent as it is", async () => {
    const waits: number[] = [];
    expect((await readBytes(file([0, new Error("NotReadableError"), 4, 10]), 0, 10, nap(waits))).byteLength).toBe(10);
    expect(waits).toEqual([200, 1000, 3000]);
  });
  it("still nothing: the file is gone, and he picks it again", async () => {
    await expect(readBytes(file([0]), 0, 10, async () => {})).rejects.toBeInstanceOf(FileGone);
    const f = fake({ size: 20, partSize: 10 });
    f.d.read = async () => {
      throw new FileGone();
    };
    await expect(sendDirect(f.d, { uploadId: "u", size: 20, partSize: 10, session: session() })).rejects.toBeInstanceOf(FileGone);
    expect(f.calls.put).toEqual([]);
    expect(f.calls.complete).toBe(0);
  });
  it("two at a time through our own server", async () => {
    const f = fake({ size: 60, partSize: 10 });
    await sendDirect(f.d, { uploadId: "u", size: 60, partSize: 10, session: session(), lanes: 2 });
    expect(f.maxInFlight()).toBe(2);
  });
});

describe("stallWatch", () => {
  const tick = (w: ReturnType<typeof stallWatch>, from: number, to: number) => {
    for (let t = from; t <= to; t += 1000) if (w.stalled(t)) return t;
    return null;
  };
  it("calls a part dead when nothing moved for STALL_MS, not before", () => {
    const w = stallWatch(0);
    w.moved(10_000);
    expect(tick(w, 1000, 200_000)).toBe(10_000 + STALL_MS);
  });
  it("lets a slow connection be slow", () => {
    const w = stallWatch(0);
    for (let t = 0; t < 300_000; t += 1000) {
      if (t % 30_000 === 0) w.moved(t);
      expect(w.stalled(t)).toBe(false);
    }
  });
  it("gives a part a short while after the phone slept", () => {
    const w = stallWatch(0);
    expect(w.stalled(1000)).toBe(false);
    expect(w.stalled(600_000)).toBe(false);
    expect(tick(w, 601_000, 700_000)).toBe(600_000 + STALL_AFTER_SLEEP_MS);
  });
});
