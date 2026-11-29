import { describe, expect, it } from "vitest";
import {
  applyLifecycleEvent,
  isAutoPickable,
  isSchedulable,
  LIFECYCLES,
  lifecycleFromItems,
  MEDIA_ROLES,
  type ClipFacts,
  type ClipItemFact,
  type Lifecycle,
} from "../lifecycle.js";

const it_ = (status: string, alreadyPosted = false): ClipItemFact => ({ status, alreadyPosted });
const facts = (lifecycle: Lifecycle, o: Partial<ClipFacts> = {}): ClipFacts => ({ role: "final", lifecycle, pending: false, wentOut: false, ...o });

describe("lifecycleFromItems (the calendar side; mirrors media_lifecycle_sync)", () => {
  it("any pending post → scheduled, from new / ready / review / scheduled", () => {
    for (const s of ["draft", "approved", "queued", "publishing", "unknown", "failed"]) {
      for (const from of ["new", "ready", "review", "scheduled"] as const) expect(lifecycleFromItems(from, [it_(s)])).toBe("scheduled");
    }
  });
  it("one platform out, another still pending → stays scheduled (cross-posting goes on)", () => {
    expect(lifecycleFromItems("scheduled", [it_("published"), it_("approved")])).toBe("scheduled");
    expect(lifecycleFromItems("scheduled", [it_("rejected", true), it_("draft")])).toBe("scheduled");
  });
  it("the last platform publishes → posted", () => {
    expect(lifecycleFromItems("scheduled", [it_("published"), it_("published"), it_("rejected")])).toBe("posted");
  });
  it("already posted on ANY platform with nothing else pending → posted", () => {
    expect(lifecycleFromItems("scheduled", [it_("rejected", true)])).toBe("posted");
    expect(lifecycleFromItems("new", [it_("rejected", true), it_("rejected")])).toBe("posted");
  });
  it("a failed or unknown post keeps the clip scheduled until the creator resolves it", () => {
    expect(lifecycleFromItems("scheduled", [it_("published"), it_("failed")])).toBe("scheduled");
    expect(lifecycleFromItems("scheduled", [it_("unknown")])).toBe("scheduled");
  });
  it("every post plainly rejected → back to new (never straight back to ready)", () => {
    expect(lifecycleFromItems("scheduled", [it_("rejected"), it_("rejected")])).toBe("new");
    expect(lifecycleFromItems("scheduled", [])).toBe("new");
  });
  it("no items: new / ready / review stay as they are", () => {
    for (const l of ["new", "ready", "review"] as const) expect(lifecycleFromItems(l, [])).toBe(l);
  });
  it("posted, used and archived never change from the calendar", () => {
    for (const l of ["posted", "used", "archived"] as const) {
      expect(lifecycleFromItems(l, [it_("draft")])).toBe(l);
      expect(lifecycleFromItems(l, [it_("rejected")])).toBe(l);
      expect(lifecycleFromItems(l, [])).toBe(l);
    }
  });
});

describe("isSchedulable / isAutoPickable", () => {
  it("only finished clips that are new, ready or scheduled can get a post", () => {
    const ok = new Set(["new", "ready", "scheduled"]);
    for (const role of MEDIA_ROLES) for (const l of LIFECYCLES) expect(isSchedulable(role, l)).toBe(role === "final" && ok.has(l));
  });
  it("automatic pickers take only clips the creator marked ready", () => {
    for (const role of MEDIA_ROLES) for (const l of LIFECYCLES) expect(isAutoPickable(role, l)).toBe(role === "final" && l === "ready");
  });
});

describe("applyLifecycleEvent (the creator's taps)", () => {
  const ok = (r: ReturnType<typeof applyLifecycleEvent>) => (r.ok ? r.lifecycle : `refused: ${r.reason}`);
  it("File away → Posted already / Ready to post / Archive from new", () => {
    expect(ok(applyLifecycleEvent(facts("new"), { kind: "file", to: "posted" }))).toBe("posted");
    expect(ok(applyLifecycleEvent(facts("new"), { kind: "file", to: "ready" }))).toBe("ready");
    expect(ok(applyLifecycleEvent(facts("new"), { kind: "file", to: "archived" }))).toBe("archived");
  });
  it("filing is idempotent (same target = no change)", () => {
    const r = applyLifecycleEvent(facts("posted", { wentOut: true }), { kind: "file", to: "posted" });
    expect(r).toEqual({ ok: true, lifecycle: "posted", changed: false });
  });
  it("a clip on the calendar can't be filed or unfiled", () => {
    for (const to of ["posted", "ready", "archived"] as const) expect(applyLifecycleEvent(facts("scheduled", { pending: true }), { kind: "file", to }).ok).toBe(false);
    expect(applyLifecycleEvent(facts("scheduled", { pending: true }), { kind: "unfile" }).ok).toBe(false);
  });
  it("a clip that went out stays posted: no Ready, no Archive, no Undo", () => {
    const out = facts("posted", { wentOut: true });
    expect(applyLifecycleEvent(out, { kind: "file", to: "ready" }).ok).toBe(false);
    expect(applyLifecycleEvent(out, { kind: "file", to: "archived" }).ok).toBe(false);
    expect(applyLifecycleEvent(out, { kind: "unfile" }).ok).toBe(false);
  });
  it("a clip filed as posted by hand (nothing went out) can be moved to Ready or undone", () => {
    expect(ok(applyLifecycleEvent(facts("posted"), { kind: "file", to: "ready" }))).toBe("ready");
    expect(ok(applyLifecycleEvent(facts("posted"), { kind: "unfile" }))).toBe("new");
  });
  it("archived → Ready / Posted / Undo", () => {
    expect(ok(applyLifecycleEvent(facts("archived"), { kind: "file", to: "ready" }))).toBe("ready");
    expect(ok(applyLifecycleEvent(facts("archived"), { kind: "file", to: "posted" }))).toBe("posted");
    expect(ok(applyLifecycleEvent(facts("archived"), { kind: "unfile" }))).toBe("new");
  });
  it("raw takes: archive or undo only; never ready, posted or approved", () => {
    const raw = facts("new", { role: "raw" });
    expect(ok(applyLifecycleEvent(raw, { kind: "file", to: "archived" }))).toBe("archived");
    expect(applyLifecycleEvent(raw, { kind: "file", to: "ready" }).ok).toBe(false);
    expect(applyLifecycleEvent(raw, { kind: "file", to: "posted" }).ok).toBe(false);
    expect(applyLifecycleEvent({ ...raw, lifecycle: "review" }, { kind: "approve" }).ok).toBe(false);
    expect(ok(applyLifecycleEvent({ ...raw, lifecycle: "archived" }, { kind: "unfile" }))).toBe("new");
  });
  it("a used raw take can't be moved at all", () => {
    for (const e of [{ kind: "file", to: "archived" }, { kind: "file", to: "ready" }, { kind: "unfile" }] as const) {
      expect(applyLifecycleEvent(facts("used", { role: "raw" }), e).ok).toBe(false);
    }
  });
  it("Approve: review → ready; ready stays; anything else is refused", () => {
    expect(ok(applyLifecycleEvent(facts("review"), { kind: "approve" }))).toBe("ready");
    expect(applyLifecycleEvent(facts("ready"), { kind: "approve" })).toEqual({ ok: true, lifecycle: "ready", changed: false });
    for (const l of ["new", "posted", "archived"] as const) expect(applyLifecycleEvent(facts(l), { kind: "approve" }).ok).toBe(false);
  });
  it("every refusal carries a reason a person can read", () => {
    for (const l of LIFECYCLES)
      for (const e of [{ kind: "file", to: "posted" }, { kind: "file", to: "ready" }, { kind: "file", to: "archived" }, { kind: "unfile" }, { kind: "approve" }] as const) {
        const r = applyLifecycleEvent(facts(l, { pending: l === "scheduled", wentOut: l === "posted" }), e);
        if (!r.ok) expect(r.reason.length).toBeGreaterThan(10);
      }
  });
});
