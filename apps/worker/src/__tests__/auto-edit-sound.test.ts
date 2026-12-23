import { describe, expect, it } from "vitest";
import { CLOUD_SOUNDS_KEY } from "@autopilot/media";
import { resolveSound, SOUND_ROTATION_LOOKBACK } from "../jobs/auto-edit.js";

/**
 * The job's bed (2026-12-08): "Any sound" rotates through Sounds using the sounds recent edits used (media_edits,
 * Studio's included), keeps to sounds long enough for the edit, and leans to a measured drop for a gym edit. A pinned
 * sound is used as is. Stub db: the SQL is routed by its table.
 */
type Row = { id: string; r2_key: string; duration_s: unknown; beats: unknown; beat_drop: unknown };
const sound = (id: string, o: Partial<Row> = {}): Row => ({ id, r2_key: `sounds/${id}.m4a`, duration_s: "60", beats: null, beat_drop: null, ...o });

function stub(sounds: Row[], recent: string[], uses: Record<string, "gym" | "talk"> = {}) {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const db = {
    async query(sql: string, params?: unknown[]) {
      calls.push({ sql, params });
      if (/from sounds where id = \$1/.test(sql)) return { rows: sounds.filter((x) => x.id === params![0]) };
      if (/from sounds/.test(sql)) return { rows: sounds };
      if (/from media_edits/.test(sql)) return { rows: recent.map((sound_id) => ({ sound_id })) };
      if (/from settings/.test(sql) && params![0] === CLOUD_SOUNDS_KEY) return { rows: [{ value: { sounds: Object.fromEntries(Object.entries(uses).map(([id, use]) => [id, { use }])) } }] };
      throw new Error(`unexpected SQL: ${sql}`);
    },
  };
  return { db: db as never, calls };
}

describe("resolveSound (Any sound rotation)", () => {
  it("never the sound the last edit used; unused ones first; looks back over the recent edits only", async () => {
    const { db, calls } = stub([sound("a"), sound("b"), sound("c")], ["a", "b"]);
    for (let seed = 1; seed <= 20; seed++) expect((await resolveSound(db, { mode: "library", soundId: null, volume: 0.8 }, seed))!.id).toBe("c");
    const q = calls.find((c) => /from media_edits/.test(c.sql))!;
    expect(q.sql).toMatch(/order by requested_at desc limit \$1/);
    expect(q.params).toEqual([SOUND_ROTATION_LOOKBACK]);
  });

  // (A measured sound with no clear drop is stored as { v: 1, t: null, stepDb: 0 }: that is "no drop", not "has one".)
  it("a gym edit leans to a sound with a measured drop, and skips one too short to cover the edit", async () => {
    const sounds = [sound("flat", { beat_drop: { v: 1, t: null, stepDb: 0 } }), sound("drop", { beat_drop: { v: 1, t: 14.2, stepDb: 6 } }), sound("tiny", { duration_s: "6", beat_drop: { v: 1, t: 2, stepDb: 8 } })];
    for (let seed = 1; seed <= 20; seed++) {
      const r = await resolveSound(stub(sounds, []).db, { mode: "library", soundId: null, volume: 0.8 }, seed, { needS: 12, want: "drop" });
      expect(r!.id).toBe("drop");
    }
  });

  it("what he said a sound is for decides: gym sounds never under a talk, talking ones never in the gym", async () => {
    const [gym, talk] = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
    const { db } = stub([sound(gym), sound(talk)], [], { [gym]: "gym", [talk]: "talk" });
    for (let seed = 1; seed <= 10; seed++) {
      expect((await resolveSound(db, { mode: "library", soundId: null, volume: 0.8 }, seed))!.id).toBe(gym);
      expect((await resolveSound(db, { mode: "library", soundId: null, volume: 0.8 }, seed, {}, true))!.id).toBe(talk);
    }
  });

  it("a pinned sound is used as is (no rotation); none / in-app → no bed; an empty library → no bed", async () => {
    const { db, calls } = stub([sound("a"), sound("b")], ["b"]);
    expect((await resolveSound(db, { mode: "library", soundId: "b", volume: 0.8 }, 1))!.id).toBe("b");
    expect(calls.some((c) => /from media_edits/.test(c.sql))).toBe(false);
    expect(await resolveSound(db, { mode: "none" } as never, 1)).toBeNull();
    expect(await resolveSound(stub([], []).db, { mode: "library", soundId: null, volume: 0.8 }, 1)).toBeNull();
  });
});
