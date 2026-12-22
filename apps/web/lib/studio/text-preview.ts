/** CSS for one text on the preview frame, derived from the shared textLayout so it matches the export. Pure. */
import type { FontId, TextLayout } from "./edl-types.js";

/** CSS family per font id (the @font-face names in components/studio/studio-fonts.css) and whether it has a real bold face. */
export const FONT_CSS: Record<FontId, { family: string; bold: boolean }> = {
  classic: { family: '"AP Classic", system-ui, sans-serif', bold: true },
  modern: { family: '"AP Modern", Impact, sans-serif', bold: false },
  strong: { family: '"AP Strong", Impact, sans-serif', bold: false },
  typewriter: { family: '"AP Typewriter", "Courier New", monospace', bold: true },
  neon: { family: '"AP Neon", cursive', bold: false },
  serif: { family: '"AP Serif", Georgia, serif', bold: false },
  clean: { family: '"AP Clean", system-ui, sans-serif', bold: false },
};

type Css = Record<string, string | number>;
const cq = (px: number) => `${Math.round((px / 1080) * 10000) / 100}cqw`;

export interface PreviewCss { box: Css; line: Css; items: "flex-start" | "center" | "flex-end" }

export function previewCss(l: TextLayout): PreviewCss {
  const items = l.align === "left" ? "flex-start" : l.align === "right" ? "flex-end" : "center";
  const tx = l.align === "left" ? "0%" : l.align === "right" ? "-100%" : "-50%";
  const box: Css = {
    left: `${l.x * 100}%`,
    top: `${l.y * 100}%`,
    transform: `translate(${tx}, -50%)`,
    fontSize: cq(l.px),
    lineHeight: cq(l.lineH),
    fontFamily: FONT_CSS[l.font].family,
    // Single-weight fonts stay at 400 so the browser does not fake a bold the renderer would not draw.
    fontWeight: l.bold && FONT_CSS[l.font].bold ? 700 : 400,
    color: l.color,
    textAlign: l.align,
    alignItems: items,
  };
  const line: Css = { whiteSpace: "pre" };
  if (l.font === "neon") {
    const g = cq(Math.max(3, Math.round(l.px * 0.14)));
    line.textShadow = `0 0 ${g} ${l.color}66, 0 0 ${cq(l.px * 0.5)} ${l.color}55`;
  }
  if (l.bg === "shadow") line.textShadow = [line.textShadow, `${cq(3)} ${cq(3)} 0 rgb(0 0 0 / 0.6)`].filter(Boolean).join(", ");
  if (l.bg === "outline") {
    line.WebkitTextStroke = `${cq(2 * Math.max(2, Math.round(l.px * 0.07)))} ${l.color.toUpperCase() === "#000000" ? "#FFFFFF" : "#000000"}`;
    line.paintOrder = "stroke fill";
  }
  if (l.bg === "box") {
    line.backgroundColor = `${l.bgColor}99`;
    line.padding = `0 ${cq(l.px * 0.22)}`;
  }
  return { box, line, items };
}
