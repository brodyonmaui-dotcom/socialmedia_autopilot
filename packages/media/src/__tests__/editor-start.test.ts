import { describe, expect, it } from "vitest";
import { getCloudQueue, sessionSeen } from "../cloud-queue.js";
import { canStartEditor, startEditor } from "../editor-start.js";

const env = { EDITOR_START_ID: "trig_0123456789abcdef", EDITOR_START_TOKEN: "test-token-that-is-not-real" };
/** One settings row in memory, with the two statements settings-row.ts uses. */
const memory = () => {
  let value: unknown = null;
  return {
    async query(sql: string, p: unknown[] = []) {
      if (sql.startsWith("select")) return { rows: value === null ? [] : [{ value }] };
      value = JSON.parse(String(p[1]));
      return { rows: [{ key: p[0] }] };
    },
  } as unknown as Parameters<typeof startEditor>[0];
};
const at = (hm: string) => new Date(`2026-06-10T${hm}:00Z`);

describe("starting an editing session from the app", () => {
  const setUp = (answer: () => Promise<Response> = async () => new Response("{}")) => {
    const db = memory();
    const sent: Array<{ url: string; init: RequestInit }> = [];
    const jobs: Array<Promise<void>> = [];
    const logged: string[] = [];
    const go = async (hm: string, e: Record<string, string> = env) => {
      const say = await startEditor(db, { env: e, timeZone: "UTC", now: at(hm), later: (f) => void jobs.push(f()), log: (l) => logged.push(l), fetch: (async (url: string, init: RequestInit) => (sent.push({ url, init }), answer())) as typeof fetch });
      await Promise.all(jobs);
      return say;
    };
    return { db, sent, logged, go };
  };

  it("not set up, or half: nothing happens", async () => {
    const t = setUp();
    expect(await t.go("10:00", {})).toBe("off");
    expect(await t.go("10:00", { EDITOR_START_TOKEN: env.EDITOR_START_TOKEN })).toBe("off");
    expect(canStartEditor({ ...env, EDITOR_START_ID: "trig_x/../../other" })).toBe(false);
    expect(t.sent).toEqual([]);
  });
  it("asks once, to that one task; a second tap, a session at work or a run that's due start nothing more", async () => {
    const t = setUp();
    expect(await t.go("10:00")).toBe("go");
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.url).toBe("https://api.anthropic.com/v1/claude_code/routines/trig_0123456789abcdef/fire");
    expect((t.sent[0]!.init.headers as Record<string, string>).authorization).toBe(`Bearer ${env.EDITOR_START_TOKEN}`);
    expect(await t.go("10:03")).toBe("starting");
    await sessionSeen(t.db, { by: "session-one", now: at("10:04") });
    expect(await t.go("10:15")).toBe("live");
    await sessionSeen(t.db, { left: true, by: "session-one", now: at("10:16") });
    expect(await t.go("10:45")).toBe("soon"); // the full run is at :48
    expect(t.sent).toHaveLength(1);
    expect(await t.go("10:20")).toBe("go");
  });
  it("one that came, had nothing left to do and went again doesn't hold up the next", async () => {
    const t = setUp();
    expect(await t.go("10:00")).toBe("go");
    await sessionSeen(t.db, { by: "session-one", now: at("10:03") });
    await sessionSeen(t.db, { left: true, by: "session-one", now: at("10:05") });
    expect(await t.go("10:06")).toBe("go");
    expect(await t.go("10:07")).toBe("starting");
  });
  it("refused: it's logged without the token, and doesn't count; no answer in time may have started one, so it does", async () => {
    const t = setUp(async () => new Response("no", { status: 401 }));
    expect(await t.go("10:00")).toBe("go");
    expect(t.logged).toEqual(["starting the editor failed: it answered 401"]);
    expect((await getCloudQueue(t.db)).starts).toEqual([]);
    const slow = setUp(async () => Promise.reject(Object.assign(new Error("late"), { name: "TimeoutError" })));
    await slow.go("10:00");
    expect((await getCloudQueue(slow.db)).starts).toHaveLength(1);
  });
  it("at most 20 a day", async () => {
    const t = setUp();
    let went = 0;
    for (let i = 0; i < 30; i++) {
      const d = new Date(at("00:00").getTime() + i * 25 * 60_000);
      const say = await startEditor(t.db, { env, timeZone: "UTC", now: d, later: () => {} });
      if (say === "go") went++;
    }
    expect(went).toBeLessThanOrEqual(20);
  });
});
