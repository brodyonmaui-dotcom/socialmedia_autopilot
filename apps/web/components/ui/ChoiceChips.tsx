import type { ReactNode } from "react";
import { cx } from "./cx.js";

export interface ChoiceOption<T extends string> {
  value: T;
  label: string;
  /** Small second line under the label. */
  hint?: string;
}

/**
 * One-of-N choice as big tappable chips (real radio inputs, so keyboard arrows and screen readers work).
 * The picked chip is the solid ink fill. `size="lg"` is 56 px tall (type picker), `md` 44 px.
 */
export function ChoiceChips<T extends string>({
  legend,
  name,
  options,
  value,
  onChange,
  columns = "grid-cols-2 sm:grid-cols-4",
  size = "md",
  helper,
  disabled = false,
  className,
}: {
  legend: ReactNode;
  name: string;
  options: readonly ChoiceOption<T>[];
  value: T | null;
  onChange: (v: T) => void;
  /** Tailwind grid-cols classes. */
  columns?: string;
  size?: "md" | "lg";
  helper?: ReactNode;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <fieldset className={cx("min-w-0", className)} disabled={disabled}>
      <legend className="ds-label mb-1.5 text-ds-muted">{legend}</legend>
      <div className={cx("grid gap-2", columns)}>
        {options.map((o) => (
          <label key={o.value} className="relative block min-w-0">
            <input type="radio" name={name} value={o.value} checked={value === o.value} onChange={() => onChange(o.value)} className="peer sr-only" />
            <span
              className={cx(
                "flex h-full flex-col items-center justify-center rounded-ds-sm border border-ds-line-strong bg-ds-card px-3 py-2 text-center font-semibold text-ds-text",
                size === "lg" ? "min-h-14 text-[16px]" : "min-h-11 text-[15px]",
                "transition-colors duration-[var(--ds-dur)] ease-ds hover:bg-ds-raised",
                "peer-checked:border-ds-invert peer-checked:bg-ds-invert peer-checked:text-ds-on-invert peer-checked:hover:bg-ds-invert",
                "peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ds-focus",
                "peer-disabled:cursor-not-allowed peer-disabled:opacity-50",
              )}
            >
              {o.label}
              {o.hint ? <span className="mt-0.5 text-[12px] font-normal leading-tight opacity-80">{o.hint}</span> : null}
            </span>
          </label>
        ))}
      </div>
      {helper ? <p className="mt-1.5 text-[13px] leading-snug text-ds-muted">{helper}</p> : null}
    </fieldset>
  );
}
