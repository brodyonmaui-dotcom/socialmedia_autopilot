import { describe, expect, it } from "vitest";
import { checkRemuxDuration, FixError } from "../fix.js";
import { insertMediaRow, type NewMediaRow } from "../library.js";
import { pendingQaResult, QA_FAST, qaAnalysisArgs } from "../qa.js";

const probe = { width: 1080, height: 1920, fps: 30, durationS: 5, hasAudio: true, hasLocationTags: false };
const base: NewMediaRow = {
  contentHash: "h",
  sourcePath: "a.mp4",
  r2Key: "library/h.mp4",
  durationS: 5,
  width: 1080,
  height: 1920,
  pillar: null,
  qa: pendingQaResult(probe),
  capturedAt: null,
  posterKey: null,
};
function fakeDb() {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  return { calls, query: async (sql: string, params: unknown[] = []) => (calls.push({ sql, params }), { rows: sql.startsWith("insert") ? [{ id: "m1" }] : [] }) };
}

describe("leaner ingest helpers", () => {
  it("QA args: unchanged by default; fast = fps then scale in front of the same analysis", () => {
    const plain = qaAnalysisArgs("in.mp4", true).join(" ");
    expect(plain).toContain("[0:v:0]split[qa_a][qa_b]");
    const fast = qaAnalysisArgs("in.mp4", true, QA_FAST).join(" ");
    expect(fast).toContain("[0:v:0]fps=2,scale=-2:360,split[qa_a][qa_b]");
    expect(fast.replace("fps=2,scale=-2:360,", "")).toBe(plain);
  });

  it("the pending placeholder is v2 (the legacy re-check ignores it) and marked pending", () => {
    expect(pendingQaResult(probe)).toMatchObject({ version: 2, pending: true, issues: [], warnings: [] });
  });

  it("insertMediaRow: other callers keep the plain insert; upload choices add columns; pending QA stores a null qa_checked_at", async () => {
    const a = fakeDb();
    await insertMediaRow(a, base);
    expect(a.calls[0]!.sql).toContain("now())");
    expect(a.calls[0]!.sql).not.toContain("role");
    const b = fakeDb();
    await insertMediaRow(b, { ...base, folder: "F", role: "raw", videoType: "yap", topic: "t", qaPending: true });
    expect(b.calls[0]!.sql).toContain("derived_from, qa_checked_at, folder, role, video_type, topic)");
    expect(b.calls[0]!.sql).toContain("$11, null, $12, $13, $14, $15)");
    expect(b.calls[0]!.params.slice(11)).toEqual(["F", "raw", "yap", "t"]);
    const c = fakeDb();
    await insertMediaRow(c, { ...base, folder: "F" });
    expect(c.calls[0]!.sql).toContain("$11, now(), $12)");
  });

  it("remux duration check: at least 1 s and not more than 30% shorter", () => {
    expect(() => checkRemuxDuration(10, 10)).not.toThrow();
    expect(() => checkRemuxDuration(10, 0.5)).toThrow(FixError);
    expect(() => checkRemuxDuration(10, 6)).toThrow(FixError);
  });
});
