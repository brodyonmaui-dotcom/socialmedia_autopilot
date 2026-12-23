import { EMPTY_METRICS } from "@autopilot/analytics";
import { describe, expect, it } from "vitest";
import { runPostNumbersOnce } from "../jobs/post-numbers.js";

const now = new Date("2026-12-20T12:00:00Z");
const ago = (h: number) => new Date(now.getTime() - h * 3_600_000);

describe("numbers of each Instagram post", () => {
  it("asks for the posts that are due, saves them, and gives up on one that never answers", async () => {
    const rows = [
      { id: "new", platform: "instagram", platform_post_id: "ig-new", scheduled_for: ago(5), trial: null, ages: [] },
      { id: "day", platform: "instagram", platform_post_id: "ig-day", scheduled_for: ago(25), trial: null, ages: [] },
      { id: "gone", platform: "instagram", platform_post_id: "ig-gone", scheduled_for: ago(26), trial: null, ages: [] },
      { id: "yt", platform: "youtube", platform_post_id: "yt", scheduled_for: ago(30), trial: null, ages: [] },
    ];
    const saved: unknown[][] = [];
    const pool = { query: async (sql: string, params?: unknown[]) => (sql.includes("insert into post_metrics") ? (saved.push(params!), { rows: [], rowCount: 1 }) : { rows, rowCount: rows.length }) };
    const asked: string[] = [];
    const source = {
      platform: "instagram" as const,
      async fetch(id: string) {
        asked.push(id);
        if (id === "ig-gone") throw new Error("does not exist");
        return { ...EMPTY_METRICS, views: 50 };
      },
    };
    const tries = new Map<string, number>();
    expect(await runPostNumbersOnce(pool, source, { now, tries, log: () => {} })).toEqual({ captured: 1, failed: 1 });
    expect(saved).toHaveLength(1);
    expect(saved[0]).toEqual(expect.arrayContaining(["day", 24]));
    for (let i = 0; i < 9; i++) await runPostNumbersOnce(pool, source, { now, tries, log: () => {} });
    expect(asked.filter((x) => x === "ig-gone")).toHaveLength(6);
    expect(asked).not.toContain("ig-new");
    expect(asked).not.toContain("yt");
  });
});
