import { DEFAULT_STYLES } from "@autopilot/media/src/style.js";
import { describe, expect, it } from "vitest";
import { beatNote, formValues, HOOK_FONT_OPTIONS, learnPhase, parseTopUp, styleFromForm, topUpText, typeFromParam } from "../form.js";

const getter = (o: Record<string, string>) => (k: string) => o[k] ?? null;
const base = (type: "workout" | "physique" = "workout") => {
  const v = formValues(DEFAULT_STYLES[type]);
  const o: Record<string, string> = { ...(v as unknown as Record<string, string>) };
  o.beatSync = v.beatSync ? "on" : "";
  o.hookOn = v.hookOn ? "on" : "";
  return o;
};

describe("formValues ↔ styleFromForm", () => {
  it("round-trips both default styles unchanged", () => {
    for (const t of ["workout", "physique"] as const) {
      const r = styleFromForm(t, getter(base(t)));
      expect(r).toEqual({ ok: true, style: DEFAULT_STYLES[t] });
    }
  });
  it("maps percents, modes and toggles", () => {
    const r = styleFromForm("workout", getter({ ...base(), originalVolumePct: "50", musicMode: "in-app", beatSync: "", hookOn: "", speed: "1.25", pick: "steady", fit: "fit", hookPosition: "center" }));
    expect(r.ok && r.style).toMatchObject({ originalVolume: 0.5, music: { mode: "in-app" }, beatSync: false, hookText: { on: false, position: "center" }, speed: 1.25, pick: "steady", fit: "fit" });
  });
  it("keeps a chosen sound and 'any sound' = null", () => {
    const id = "123e4567-e89b-42d3-a456-426614174000";
    expect(styleFromForm("workout", getter({ ...base(), soundId: id }))).toMatchObject({ ok: true, style: { music: { mode: "library", soundId: id } } });
    expect(styleFromForm("workout", getter({ ...base(), soundId: "" }))).toMatchObject({ ok: true, style: { music: { soundId: null } } });
  });
  it("says why in plain words: blanks, bounds, reversed ranges", () => {
    expect(styleFromForm("workout", getter({ ...base(), lengthMin: "" }))).toEqual({ ok: false, error: "Fill in every number (a blank or a letter can't be used)." });
    expect(styleFromForm("workout", getter({ ...base(), lengthMax: "90" }))).toMatchObject({ ok: false, error: expect.stringContaining("between 5 and 60 seconds") });
    expect(styleFromForm("workout", getter({ ...base(), lengthMin: "30", lengthMax: "20" })).ok).toBe(false);
    expect(styleFromForm("workout", getter({ ...base(), maxClips: "13" }))).toMatchObject({ ok: false, error: expect.stringContaining("1 to 12") });
    expect(styleFromForm("workout", getter({ ...base(), speed: "2" }))).toMatchObject({ ok: false, error: "Speed must be 0.75×, 1× or 1.25×." });
  });
  it("the hook font: kept, defaulted to classic, refused when unknown", () => {
    expect(styleFromForm("workout", getter({ ...base(), hookFont: "neon" }))).toMatchObject({ ok: true, style: { hookText: { font: "neon" } } });
    expect(styleFromForm("workout", getter({ ...base(), hookFont: "" }))).toMatchObject({ ok: true, style: { hookText: { font: "classic" } } });
    expect(styleFromForm("workout", getter({ ...base(), hookFont: "comic" }))).toEqual({ ok: false, error: "Pick a text font from the list." });
    expect(HOOK_FONT_OPTIONS.map((f) => f.id)).toEqual(["classic", "modern", "strong", "typewriter", "neon", "serif", "clean"]);
  });
  it("accepts a decimal comma", () => {
    expect(styleFromForm("workout", getter({ ...base(), shotMin: "0,8" }))).toMatchObject({ ok: true, style: { shotS: [0.8, 2.2] } });
  });
});

describe("small helpers", () => {
  it("typeFromParam defaults to workout", () => {
    expect(typeFromParam("physique")).toBe("physique");
    expect(typeFromParam("yap")).toBe("workout");
    expect(typeFromParam(undefined)).toBe("workout");
    expect(typeFromParam(["physique", "x"])).toBe("physique");
  });
  it("beatNote only when beat sync has no sound to follow", () => {
    expect(beatNote("in-app", true)).toMatch(/needs a sound/);
    expect(beatNote("library", true)).toBeNull();
    expect(beatNote("none", false)).toBeNull();
  });
  it("learnPhase", () => {
    expect(learnPhase(null)).toBe("none");
    expect(learnPhase({ status: "running" })).toBe("working");
    expect(learnPhase({ status: "done" })).toBe("ready");
    expect(learnPhase({ status: "done", acceptedAt: "x" })).toBe("used");
    expect(learnPhase({ status: "failed" })).toBe("failed");
  });
  it("top-up number is a whole 0..20", () => {
    expect(parseTopUp("4", 20)).toBe(4);
    expect(parseTopUp("21", 20)).toBeNull();
    expect(parseTopUp("-1", 20)).toBeNull();
    expect(parseTopUp("", 20)).toBeNull();
    expect(topUpText(0)).toMatch(/Off/);
    expect(topUpText(1)).toBe("Keeps 1 edit waiting in Review.");
  });
});
