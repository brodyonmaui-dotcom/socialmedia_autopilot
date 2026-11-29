import { cx } from "./cx.js";

/**
 * Determinate bar: hairline track, blue fill, role=progressbar. `value` is 0..1. `size="lg"` is the overall bar
 * (8 px), default 6 px. `paused` swaps the fill to the muted ink (not blue: nothing is moving).
 */
export function ProgressBar({ value, label, size = "md", paused = false, className }: { value: number; label: string; size?: "md" | "lg"; paused?: boolean; className?: string }) {
  const pct = Math.round(Math.max(0, Math.min(1, value)) * 100);
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct}
      className={cx("overflow-hidden rounded-ds-xs border border-ds-line bg-ds-raised", size === "lg" ? "h-2" : "h-1.5", className)}
    >
      <div className={cx("h-full transition-[width] duration-[var(--ds-dur)] ease-ds", paused ? "bg-ds-muted" : "bg-ds-accent")} style={{ width: `${pct}%` }} />
    </div>
  );
}
