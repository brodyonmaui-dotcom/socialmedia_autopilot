import { describe, expect, it } from "vitest";
import { dayTitle, EXERCISES, inferDay, MUSCLES, tallyLine, templateCaptionLeads, type Platform } from "@autopilot/core";
import { buildCaptionUserMessage, composeCaption, spendKey, type CaptionDb } from "../auto/caption-ai.js";
import { lintText } from "../voice-lint.js";

/**
 * F33: captions follow the template's pattern (split "My current N-day split…", day "<Day> day, full workout…", gym
 * edit a hook line) with or without AI, and every text a template can draw on a video passes the privacy rules of the
 * caption lint (the worker lints them again before rendering; this pins that none of them is ever dropped).
 */
function fakeDb(initial: Record<string, number> = {}): CaptionDb & { data: Record<string, number> } {
  const data = { ...initial };
  return {
    data,
    async query(sql: string, params: unknown[] = []) {
      if (/^select value from settings/i.test(sql)) return { rows: (params[0] as string) in data ? [{ value: data[params[0] as string] }] : [] };
      if (/insert into settings/i.test(sql)) {
        const k = params[0] as string;
        data[k] = (data[k] ?? 0) + Number(params[1]);
        return { rows: [] };
      }
      return { rows: [] };
    },
  };
}
const NOW = new Date("2026-12-03T12:00:00Z");
const fakeClient = (caption: string, seen: string[] = []) =>
  ({
    messages: {
      parse: async (req: { messages: Array<{ content: string }> }) => {
        seen.push(req.messages[0]!.content);
        return { stop_reason: "end_turn", parsed_output: { caption }, usage: { input_tokens: 400, output_tokens: 40 } };
      },
    },
  }) as never;
const privacy = (text: string) => lintText({ text, kind: "caption" }).issues.filter((i) => i.rule.startsWith("privacy."));

describe("template captions (F33)", () => {
  it("without AI: the template caption leads with the pattern on every platform, lint-clean", async () => {
    for (const platform of ["instagram", "tiktok", "youtube"] as Platform[]) {
      for (const [template, lead] of [
        [{ kind: "split-breakdown", days: 4 }, "My current four-day split"],
        [{ kind: "day-breakdown", dayName: "Back & Biceps" }, "Back & biceps day, full workout"],
      ] as const) {
        const r = await composeCaption({ group: "gym", platform, seed: `t-${platform}`, template });
        expect(r.source).toBe("template");
        expect(r.caption!.startsWith(lead), r.caption!).toBe(true);
        expect(lintText({ text: r.caption!, kind: "caption", platform }).issues.filter((i) => i.severity === "error"), r.caption!).toEqual([]);
      }
    }
  });

  it("with AI: the prompt asks for the pattern; a reply that drops it falls back to the template caption", async () => {
    const seen: string[] = [];
    const ok = await composeCaption(
      { group: "gym", platform: "instagram", seed: "a1", template: { kind: "day-breakdown", dayName: "Push" } },
      { apiKey: "k", db: fakeDb(), now: NOW, client: fakeClient("Push day, full workout, chest is cooked…\nNothing fancy, just the plan.", seen) },
    );
    expect(ok.source).toBe("ai");
    expect(ok.caption!.startsWith("Push day, full workout, chest is cooked…")).toBe(true);
    expect(seen[0]).toContain('The first line must start with exactly "Push day, full workout"');
    const db = fakeDb();
    const off = await composeCaption({ group: "gym", platform: "instagram", seed: "a2", template: { kind: "split-breakdown", days: 5 } }, { apiKey: "k", db, now: NOW, client: fakeClient("Here's how I train every week…") });
    expect(off.source).toBe("template");
    expect(off.caption!.startsWith("My current five-day split")).toBe(true);
    expect(db.data[spendKey(NOW)]).toBeGreaterThan(0); // the unusable reply still counted in the shared cap
    expect(buildCaptionUserMessage({ group: "gym", platform: "tiktok", recentCaptions: [], template: { kind: "gym-edit" } })).not.toMatch(/must start with/);
  });

  it("every label a template can draw passes the privacy rules", () => {
    const labels: string[] = ["Full Workout", "Gym Day"];
    for (const e of EXERCISES) labels.push(e.name, e.name.toUpperCase(), `${e.name}\n4 × 10`, dayTitle(inferDay([{ id: e.id, sets: 3 }])!.name));
    for (const m of MUSCLES) for (let n = 1; n <= 30; n++) labels.push(tallyLine(n, m));
    for (let n = 1; n <= 6; n++) labels.push(`Day ${n}`, `My ${n}-Day Workout Split`);
    for (const pair of ["Back & Biceps", "Chest & Triceps", "Chest & Back", "Glutes & Hamstrings", "Upper Body", "Lower Body", "Full Body", "Abs", "Arm", "Leg", "Push", "Pull"]) labels.push(dayTitle(pair));
    labels.push(MUSCLES.slice(0, 3).join(" / "), "Quads / Hamstrings / Glutes / Calves");
    for (const t of labels) expect(privacy(t.replace(/\n/g, " ")), t).toEqual([]);
    for (const n of [3, 4, 5, 6]) for (const l of templateCaptionLeads({ kind: "split-breakdown", days: n })) expect(privacy(l), l).toEqual([]);
  });
});
