import { PLATFORMS } from "@autopilot/core";
import { movePastDraftsAction } from "../../app/calendar/actions.js";
import { instantText, SKIP_TEXT, type PastDraftRow } from "../../lib/calendar/past-drafts.js";
import { Button, ButtonLink, Dialog, PLATFORM_NAME, PlatformLogo } from "../ui/index.js";

/** "Day 10" for a series row whose title doesn't already say it (the order follows the day). */
const dayLabel = (r: PastDraftRow): string | null => (r.series && !new RegExp(`\\bday\\s*${r.series.day}\\b`, "i").test(r.title) ? `Day ${r.series.day}` : null);

/**
 * F30 `?fixpast=<id>` / `?fixpast=all`: confirm moving past drafts to the next open slots. The times shown come
 * from previewPastDrafts (12-hour, creator zone); the action re-plans inside its locks. Moving never approves: every
 * post stays a draft. Rows are grouped per platform in the planned order (oldest first, a series by day).
 */
export function PastDraftsDialog({ closeHref, back, rows, timeZone, single }: { closeHref: string; back: string; rows: PastDraftRow[]; timeZone: string; single: boolean }) {
  const ready = rows.filter((r) => r.to != null);
  const stuck = rows.filter((r) => r.to == null);
  const one = single ? rows[0] : undefined;
  const title = single
    ? one?.to
      ? "Move to next open slot"
      : "No slot to offer"
    : ready.length
      ? `Move ${ready.length === 1 ? "1 past draft" : `${ready.length} past drafts`}`
      : "Nothing to move";
  const groups = PLATFORMS.map((platform) => ({ platform, rows: rows.filter((r) => r.platform === platform) })).filter((g) => g.rows.length > 0);
  return (
    <Dialog
      open
      closeHref={closeHref}
      title={title}
      footer={
        <>
          <ButtonLink href={closeHref} variant="outline" scroll={false}>
            Cancel
          </ButtonLink>
          {ready.length ? (
            <form action={movePastDraftsAction}>
              <input type="hidden" name="back" value={back} />
              {ready.map((r) => (
                <input key={r.id} type="hidden" name="itemId" value={r.id} />
              ))}
              <Button type="submit" variant="solid" block>
                {single ? "Move" : `Move ${ready.length}`}
              </Button>
            </form>
          ) : null}
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {one?.to ? (
          <p className="text-[15px] text-ds-text">
            Move {PLATFORM_NAME[one.platform]} to <strong className="font-semibold">{instantText(one.to, timeZone)}</strong>? It stays a draft: approve it when you&rsquo;re happy.
          </p>
        ) : null}
        {groups.map((g) => (
          <section key={g.platform} aria-label={PLATFORM_NAME[g.platform]} className="flex flex-col">
            {single ? null : (
              <h3 className="flex items-center gap-2 pb-1 text-[13px] font-semibold text-ds-muted">
                <PlatformLogo platform={g.platform} size={14} className="text-ds-text" />
                {PLATFORM_NAME[g.platform]} · <span className="ds-num">{g.rows.length}</span>
              </h3>
            )}
            <ul className="flex flex-col divide-y divide-ds-line border-y border-ds-line">
              {g.rows.map((r) => (
                <li key={r.id} className="flex flex-col gap-0.5 py-2.5 text-[14px] leading-snug">
                  <span className="flex min-w-0 items-center gap-2 text-ds-text">
                    {single ? <PlatformLogo platform={r.platform} size={14} /> : null}
                    {dayLabel(r) ? <span className="shrink-0 text-[12px] font-semibold text-ds-muted">{dayLabel(r)}</span> : null}
                    <span className="min-w-0 truncate">{r.title || "Untitled clip"}</span>
                  </span>
                  <span className="ds-num text-ds-muted">
                    {r.from ? instantText(r.from, timeZone) : "No time"}
                    {" → "}
                    {r.to ? <span className="text-ds-text">{instantText(r.to, timeZone)}</span> : <span>stays: {SKIP_TEXT[r.reason ?? "not-past"]}</span>}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        ))}
        {stuck.length && ready.length ? (
          <p className="text-[13px] text-ds-muted">{stuck.length === 1 ? "1 draft stays where it is." : `${stuck.length} drafts stay where they are.`}</p>
        ) : null}
        <p className="text-[13px] text-ds-muted">Moved posts stay drafts: nothing is approved or posted. Each goes out only after you approve it.</p>
      </div>
    </Dialog>
  );
}
