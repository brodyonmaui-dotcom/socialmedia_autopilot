import { describe, expect, it, vi } from "vitest";
import { catchupSteps, catchupSummary, formatRun, toggleBlock } from "../catchup-view.js";
import { CATCHUP_AUTO_KEY, CATCHUP_PROBE_OK_KEY, readState, setCatchupAuto, type CatchupStatus } from "../../settings/ig-catchup.js";

describe("catch-up steps mirror the runbook", () => {
  const steps = catchupSteps();
  it("six steps, in order, with the exact commands", () => {
    expect(steps.map((s) => s.title)).toEqual(["Deploy and migrate (once)", "Probe (read-only)", "Set the probe flag (your call)", "Plan (read-only)", "Apply (drafts only)", "Approve on the phone"]);
    expect(steps[1]!.command).toBe("cd /opt/autopilot && ./infra/probe.sh ig-media");
    expect(steps[3]!.command).toBe("cd /opt/autopilot && ./infra/probe.sh catchup --plan");
    expect(steps[4]!.command).toBe("cd /opt/autopilot && ./infra/probe.sh catchup --apply --max 10");
    expect(steps[2]!.command).toContain("'ig_catchup_probe_ok', 'true'");
  });
  it("marks exactly the state-changing steps", () => {
    expect(steps.map((s) => s.changes)).toEqual([true, false, true, false, true, false]);
  });
  it("never puts a secret or host in a command", () => {
    for (const s of steps) expect(s.command ?? "").not.toMatch(/ssh |@\d|token|password/i);
  });
});

describe("summary and formatting", () => {
  const base: CatchupStatus = { probeOk: false, auto: false, lastRunAt: null, clips: 0, drafts: { tiktok: { drafts: 2, scheduled: 1, posted: 0 }, youtube: { drafts: 0, scheduled: 0, posted: 3 } }, needsFile: [], needsFileTotal: 0, check: null };
  it("counts", () => {
    expect(catchupSummary(base)).toEqual({ clipsMeta: "None yet", tiktok: "1 scheduled · 0 posted", youtube: "0 scheduled · 3 posted" });
    expect(catchupSummary({ ...base, clips: 1 }).clipsMeta).toBe("1 clip in your library from Instagram");
  });
  it("12-hour run time in the creator zone", () => {
    expect(formatRun("2026-12-01T09:10:00Z", "America/New_York")).toMatch(/4:10 AM/);
    expect(formatRun(null, "UTC")).toBe("Never");
    expect(formatRun("garbage", "UTC")).toBe("Never");
  });
  it("the toggle is locked until the probe flag is set, but can always be turned off", () => {
    expect(toggleBlock(false, false)).toMatch(/Locked/);
    expect(toggleBlock(true, false)).toBeNull();
    expect(toggleBlock(false, true)).toBeNull();
  });
});

describe("readState", () => {
  it("keeps only well-formed Instagram links and caps field lengths", () => {
    const s = readState({ lastRunAt: "2026-12-01T09:10:00Z", counts: { check: 4 }, needsFile: [{ permalink: "https://www.instagram.com/reel/abc/", date: "2026-11-02", captionStart: "x".repeat(500), why: "no file from Instagram" }, { permalink: "https://evil.example/x", date: "d", captionStart: "", why: "" }, null, "x"] });
    expect(s.needsFile).toHaveLength(1);
    expect(s.needsFile[0]!.captionStart).toHaveLength(120);
    expect(s.check).toBe(4);
    expect(readState(undefined)).toEqual({ lastRunAt: null, needsFile: [], check: null });
    expect(readState({ needsFile: "nope" }).needsFile).toEqual([]);
  });
});

describe("setCatchupAuto", () => {
  const fake = (probe: unknown, auto: unknown) => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        if (/select value from settings/.test(sql)) return { rows: params[0] === CATCHUP_PROBE_OK_KEY ? (probe === undefined ? [] : [{ value: probe }]) : params[0] === CATCHUP_AUTO_KEY ? (auto === undefined ? [] : [{ value: auto }]) : [], rowCount: 1 };
        return { rows: [], rowCount: 1 };
      }),
    };
    return { pool: pool as never, calls };
  };
  it("refuses to turn on before the probe flag is true, writing nothing", async () => {
    const { pool, calls } = fake(undefined, undefined);
    expect(await setCatchupAuto(pool, true)).toMatchObject({ ok: false });
    expect(calls.some((c) => /insert into settings/.test(c.sql) || /insert into alerts/.test(c.sql))).toBe(false);
  });
  it("turns on once the probe flag is true, with an audit row; never writes the probe flag", async () => {
    const { pool, calls } = fake(true, undefined);
    expect(await setCatchupAuto(pool, true)).toEqual({ ok: true, after: true });
    const writes = calls.filter((c) => /insert into settings/.test(c.sql));
    expect(writes).toHaveLength(1);
    expect(writes[0]!.params[0]).toBe(CATCHUP_AUTO_KEY);
    expect(calls.some((c) => /insert into alerts/.test(c.sql) && String(c.params[1]).includes("daily catch-up: on"))).toBe(true);
  });
  it("turning off works even without the probe flag", async () => {
    const { pool } = fake(undefined, true);
    expect(await setCatchupAuto(pool, false)).toEqual({ ok: true, after: false });
  });
});
