import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

/**
 * Next's loading.tsx looks harmless, but with one in place (15.5.29) a page here no longer updated after an action: an
 * archived clip stayed on screen and "Acknowledge all" hung on "Clearing…" (seen in a real browser, 2026-12-23).
 * NavProgress answers the tap instead. Try both of those by hand before allowing one again.
 */
it("no loading.tsx anywhere in the app", () => {
  const app = join(dirname(fileURLToPath(import.meta.url)), "..");
  const files = readdirSync(app, { recursive: true }).map(String);
  expect(files.length).toBeGreaterThan(20);
  expect(files.filter((f) => /(^|\/)loading\.[jt]sx?$/.test(f))).toEqual([]);
});
