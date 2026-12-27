import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * The web bundle must never pull in @autopilot/media's ffmpeg side (exec.ts/probe.ts use node:child_process
 * and node:fs). Only these may be imported from the web app: the import-free `qa-types`, `reel-plan` and `edl` (F24), and
 * `storage` (the R2 client for sound uploads: aws-sdk + node:fs streams, no ffmpeg / child_process), and
 * F27's `auto-edit-store` + `style` (SQL and zod only, no node:* imports: /review and /styles), and F33's
 * `template-settings` (zod + core only: template ids, options, split, talking style; client components may import it),
 * and `split-import` (2026-12-07: core + template-settings only; "Paste your program" reads the text in the browser),
 * and `cloud-edits`, `cloud-memory`, `cloud-clips`, `cloud-sounds` (2026-12-22: SQL + cloud-rules + edl only; Claude's cloud
 * editor, what it remembers, what it saw in each clip and heard in each sound), and `cloud-queue`, `cloud-moments`,
 * `cloud-rules`, `cloud-words`, `editor-start`, `settings-row` (2026-12-23: the same; Claude's list, moments from long
 * talks, the rules, transcripts, starting a session, one settings row), and `cloud-remake` (a new try of a posted reel), and
 * `upload-asks` and `upload-diary` (2026-12-27: the same; what he wants made of a video that's still uploading, and what
 * the phone and the worker wrote down about it).
 */
const web = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const SKIP = new Set(["node_modules", "__tests__", "public"]);

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name) || name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sources(p));
    else if (/\.(ts|tsx|mts|js|mjs|jsx)$/.test(name) && !name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

describe("web imports of @autopilot/media", () => {
  const files = sources(web);

  it("scans the web sources", () => {
    expect(files.length).toBeGreaterThan(20);
    expect(files.some((f) => f.endsWith(join("lib", "library", "qa-issues.ts")))).toBe(true);
  });

  it("only via @autopilot/media/src/qa-types, reel-plan, edl, storage, auto-edit-store, style, template-settings, split-import, cloud-*, editor-start, settings-row, edit-alerts, archive-clean, feedback, upload-asks or upload-diary", () => {
    const bad: string[] = [];
    let ok = 0;
    for (const f of files) {
      for (const m of readFileSync(f, "utf8").matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'](@autopilot\/media(?:\/[^"']*)?)["']/g)) {
        if (/^@autopilot\/media\/src\/(qa-types|reel-plan|edl|storage|auto-edit-store|style|template-settings|split-import|cloud-edits|cloud-memory|cloud-clips|cloud-sounds|cloud-queue|cloud-remake|cloud-moments|cloud-words|editor-start|cloud-rules|settings-row|edit-alerts|archive-clean|feedback|upload-asks|upload-diary)(\.js|\.ts)?$/.test(m[1]!)) ok++;
        else bad.push(`${relative(web, f)}: ${m[1]}`);
      }
    }
    expect(bad).toEqual([]);
    expect(ok).toBeGreaterThan(0);
  });

  it("the allowed reel-plan and storage files never reach for ffmpeg", () => {
    for (const f of ["reel-plan.ts", "edl.ts", "storage.ts"]) {
      const src = readFileSync(resolve(web, "../../packages/media/src", f), "utf8");
      expect(src).not.toMatch(/from\s+["'](node:)?child_process["']|from\s+["']\.\/(exec|probe|fix|qa|poster)\.js["']/);
    }
    for (const f of ["reel-plan.ts", "edl.ts"]) expect(readFileSync(resolve(web, "../../packages/media/src", f), "utf8")).not.toMatch(/^import /m);
  });

  it("cloud-edits and cloud-rules import no node module and nothing with ffmpeg", () => {
    const deps = (f: string) => [...readFileSync(resolve(web, "../../packages/media/src", f), "utf8").matchAll(/(?:^import|^export|^\}) ?[^;]*?from ["']([^"']+)["']/gm)].map((m) => m[1]);
    expect([...new Set(deps("cloud-edits.ts"))].sort()).toEqual(["./cloud-clips.js", "./cloud-memory.js", "./cloud-queue.js", "./cloud-remake.js", "./cloud-rules.js", "./cloud-sounds.js", "./edit-alerts.js", "./edl.js", "./sessions.js", "@autopilot/core"]);
    expect([...new Set(deps("cloud-memory.ts"))].sort()).toEqual(["./sessions.js", "./settings-row.js"]);
    expect([...new Set(deps("cloud-clips.ts"))].sort()).toEqual(["./cloud-rules.js", "./sessions.js", "./settings-row.js"]);
    expect([...new Set(deps("cloud-sounds.ts"))].sort()).toEqual(["./sessions.js", "./settings-row.js"]);
    expect([...new Set(deps("cloud-queue.ts"))].sort()).toEqual(["./cloud-rules.js", "./edit-alerts.js", "./sessions.js", "./settings-row.js"]);
    expect([...new Set(deps("cloud-remake.ts"))].sort()).toEqual(["./cloud-queue.js", "./cloud-rules.js", "./edl.js", "./sessions.js"]);
    expect([...new Set(deps("cloud-moments.ts"))].sort()).toEqual(["./cloud-queue.js", "./sessions.js", "./settings-row.js"]);
    for (const f of ["settings-row.ts", "cloud-memory.ts", "cloud-clips.ts", "cloud-sounds.ts", "cloud-queue.ts", "cloud-moments.ts"]) expect(readFileSync(resolve(web, "../../packages/media/src", f), "utf8")).toContain('import type { AutoEditDb } from "./sessions.js"');
    expect(deps("settings-row.ts")).toEqual(["./sessions.js"]);
    expect([...new Set(deps("archive-clean.ts"))].sort()).toEqual(["./cloud-queue.js", "./sessions.js", "./settings-row.js", "@autopilot/core"]);
    expect(readFileSync(resolve(web, "../../packages/media/src/edit-alerts.ts"), "utf8").match(/^import .*$/gm)).toEqual(['import { REDO_PENDING_SQL, SENT_BACK_SQL } from "@autopilot/core";', 'import type { AutoEditDb } from "./sessions.js";']);
    expect(readFileSync(resolve(web, "../../packages/media/src/cloud-edits.ts"), "utf8")).toContain('import type { AutoEditDb } from "./sessions.js"');
    expect(deps("cloud-rules.ts")).toEqual(["./edl.js"]);
  });

  it("split-import (read in the browser) imports only core and template-settings", () => {
    const src = readFileSync(resolve(web, "../../packages/media/src", "split-import.ts"), "utf8");
    expect([...src.matchAll(/^import [^;]*?from ["']([^"']+)["']/gm)].map((m) => m[1])).toEqual(["@autopilot/core", "./template-settings.js"]);
  });
});
