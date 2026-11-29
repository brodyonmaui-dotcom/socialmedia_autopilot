import { describe, expect, it } from "vitest";
import { DEFAULT_CADENCE, localDate, localToUtc, type Platform } from "@autopilot/core";
import type { BatchItemView, EditorMeta } from "../../batches/types.js";
import { makeBatch, makeItem } from "../../batches/__tests__/fixtures.js";
import { planEdits } from "../move.js";
import { planTomorrow, tomorrowWindow, type SlotItem } from "../slotting.js";

const NOW = new Date("2026-11-13T12:00:00.000Z"); // a Friday
const TZ = "UTC";
const meta = (flags: EditorMeta["flags"] = []): EditorMeta => ({ source: "CapCut", pillar: "gym", when: "today", earliest: null, approvedInEditor: true, flags });
const ed = (platform: Platform, over: Partial<BatchItemView> = {}) =>
  makeItem({ platform, mediaId: "media-r1", origin: "editor", editor: meta(), scheduledFor: "2026-11-13T18:30:00.000Z", title: platform === "youtube" ? "Morning setup" : null, createdAt: "2026-11-13T10:00:00.000Z", ...over });

describe("Move to tomorrow", () => {
  const items = (ps: Platform[]): SlotItem[] => ps.map((p, i) => ({ id: `it-${i}`, platform: p, status: "draft", origin: "editor", earliest: null }));
  const { notBefore, notAfter, date } = tomorrowWindow(NOW, TZ);

  it("re-slots every platform inside tomorrow (creator zone), same day, no stagger", () => {
    const r = planTomorrow(items(["instagram", "youtube", "tiktok"]), { now: NOW, timeZone: TZ, cadence: DEFAULT_CADENCE, existing: [] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    for (const iso of Object.values(r.slots)) {
      const t = Date.parse(iso);
      expect(t >= notBefore.getTime() && t < notAfter.getTime()).toBe(true);
      expect(localDate(new Date(t), TZ)).toBe(date);
    }
    expect(Object.keys(r.slots)).toHaveLength(3);
  });

  it("refuses (and places nothing) when tomorrow is at the cap for one platform", () => {
    const cadence = { ...DEFAULT_CADENCE, dailyCaps: { ...DEFAULT_CADENCE.dailyCaps, tiktok: 2 } };
    const existing = [
      { platform: "tiktok" as const, scheduledFor: `${date}T10:00:00.000Z` },
      { platform: "tiktok" as const, scheduledFor: `${date}T13:00:00.000Z` },
    ];
    const r = planTomorrow(items(["instagram", "tiktok"]), { now: NOW, timeZone: TZ, cadence, existing });
    expect(r).toEqual({ ok: false, error: "TT is at its daily cap tomorrow; nothing changed" });
  });

  it("respects trial.editor.earliest and refuses non-drafts / weekly items", () => {
    const earliest = `${date}T17:00:00.000Z`;
    const r = planTomorrow([{ id: "a", platform: "instagram", status: "draft", origin: "editor", earliest }], { now: NOW, timeZone: TZ, cadence: DEFAULT_CADENCE, existing: [] });
    expect(r.ok && Date.parse(r.slots.a!) >= Date.parse(earliest)).toBe(true);
    expect(planTomorrow([{ id: "a", platform: "instagram", status: "approved", origin: "editor", earliest: null }], { now: NOW, timeZone: TZ, cadence: DEFAULT_CADENCE, existing: [] }).ok).toBe(false);
    expect(planTomorrow([{ id: "a", platform: "instagram", status: "draft", origin: null, earliest: null }], { now: NOW, timeZone: TZ, cadence: DEFAULT_CADENCE, existing: [] }).ok).toBe(false);
  });

  it("HH:MM earliest (creator-local, as the ingest writes it) narrows tomorrow's window", () => {
    const zone = "America/New_York"; // fixture zone, not the creator's
    const tw = tomorrowWindow(NOW, zone);
    const one = (earliest: string | null) => planTomorrow([{ id: "a", platform: "instagram", status: "draft", origin: "editor", earliest }], { now: NOW, timeZone: zone, cadence: DEFAULT_CADENCE, existing: [] });
    const free = one(null);
    const late = one("17:00");
    expect(free.ok && late.ok).toBe(true);
    if (!free.ok || !late.ok) return;
    const cut = localToUtc(tw.date, "17:00", zone).getTime();
    expect(Date.parse(free.slots.a!)).toBeLessThan(cut);
    expect(Date.parse(late.slots.a!)).toBeGreaterThanOrEqual(cut);
    expect(Date.parse(late.slots.a!)).toBeLessThan(tw.notAfter.getTime());
  });

  it("HH:MM earliest so late that nothing fits returns the all-or-nothing error", () => {
    const r = planTomorrow(items(["instagram", "youtube"]).map((i) => ({ ...i, earliest: "23:59" })), { now: NOW, timeZone: TZ, cadence: DEFAULT_CADENCE, existing: [] });
    expect(r).toEqual({ ok: false, error: "no free IG time tomorrow; nothing changed" });
  });

  it("planEdits writes edit {scheduledFor} via planTransition, all or nothing", () => {
    const a = ed("instagram", { scheduledFor: null });
    const b = ed("youtube", { status: "published", platformPostId: "x" });
    const batch = makeBatch([a, b]);
    const ok = planEdits(batch, [{ itemId: a.id, patch: { scheduledFor: "2026-11-14T10:00:00.000Z" } }], NOW);
    expect(ok).toEqual({ ok: true, batchStatus: "approved", changes: [{ itemId: a.id, from: "draft", to: "draft", eventKind: "edit", patch: { scheduled_for: "2026-11-14T10:00:00.000Z" } }] });
    const bad = planEdits(batch, [{ itemId: a.id, patch: { scheduledFor: "2026-11-14T10:00:00.000Z" } }, { itemId: b.id, patch: { scheduledFor: "2026-11-14T11:00:00.000Z" } }], NOW);
    expect(bad.ok).toBe(false);
  });
});
