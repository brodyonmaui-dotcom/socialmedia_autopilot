import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { EDL_FONTS } from "../edl-types.js";
import { FONT_CSS, previewCss } from "../text-preview.js";
import { textLayout } from "../edl-types.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..");
const css = readFileSync(join(root, "apps/web/components/studio/studio-fonts.css"), "utf8");

describe("studio text fonts (F32)", () => {
  it("every @font-face file exists under public/fonts, is the same TTF the worker ships, with the /app basePath", () => {
    const urls = [...css.matchAll(/url\("([^"]+)"\)/g)].map((m) => m[1]!);
    expect(urls.length).toBeGreaterThanOrEqual(EDL_FONTS.length);
    for (const u of urls) {
      expect(u.startsWith("/app/fonts/"), u).toBe(true);
      const file = u.slice("/app/fonts/".length);
      const pub = join(root, "apps/web/public/fonts", file);
      expect(existsSync(pub), pub).toBe(true);
      expect(readFileSync(pub).equals(readFileSync(join(root, "assets/fonts", file))), `${file} differs from assets/fonts`).toBe(true);
    }
  });
  it("each font id has a family declared in the CSS and used by the preview", () => {
    for (const id of EDL_FONTS) {
      const fam = FONT_CSS[id].family.match(/"([^"]+)"/)![1]!;
      expect(css).toContain(`font-family: "${fam}"`);
      expect(previewCss(textLayout({ text: "x", startS: 0, endS: 1, position: "center", style: "bold", font: id })).box.fontFamily).toBe(FONT_CSS[id].family);
    }
  });
});
