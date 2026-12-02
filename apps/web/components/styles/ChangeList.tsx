import type { StyleChange } from "@autopilot/media/src/style.js";

/** "Length: 15–30 s → 20–35 s": the plain-words diff between two styles. */
export function ChangeList({ changes, empty }: { changes: StyleChange[]; empty: string }) {
  if (changes.length === 0) return <p className="text-[14px] text-ds-muted">{empty}</p>;
  return (
    <ul aria-label="What changes" className="flex flex-col divide-y divide-ds-line border-y border-ds-line">
      {changes.map((c) => (
        <li key={c.field} className="flex flex-col gap-0.5 py-2 text-[14px] sm:flex-row sm:items-baseline sm:gap-3">
          <span className="font-semibold text-ds-text sm:w-40 sm:shrink-0">{c.label}</span>
          <span className="text-ds-muted">
            <span className="ds-num">{c.from}</span> <span aria-label="becomes">→</span> <span className="ds-num font-semibold text-ds-text">{c.to}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}
