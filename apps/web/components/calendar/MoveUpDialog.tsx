import { moveUpAction } from "../../app/calendar/actions.js";
import { moveUpKey, moveUpText, type MoveUpRow } from "../../lib/calendar/move-up.js";
import { instantText } from "../../lib/calendar/past-drafts.js";
import { Button, ButtonLink, Dialog, InlineNotice, PlatformLogo } from "../ui/index.js";

/** Above the calendar when approved posts could go out on an earlier day. Renders nothing for none. */
export function MoveUpNotice({ rows, href }: { rows: MoveUpRow[]; href: string }) {
  if (rows.length === 0) return null;
  return <InlineNotice action={{ label: "See the new times", href, scroll: false }}>{moveUpText(rows)}</InlineNotice>;
}

/** `?moveup=1`: every new time, then one tap. The action writes exactly this list or nothing. */
export function MoveUpDialog({ closeHref, back, rows, timeZone }: { closeHref: string; back: string; rows: MoveUpRow[]; timeZone: string }) {
  return (
    <Dialog
      open
      closeHref={closeHref}
      title={rows.length ? `Move up ${rows.length === 1 ? "1 post" : `${rows.length} posts`}` : "Nothing to move up"}
      footer={
        <>
          <ButtonLink href={closeHref} variant="outline" scroll={false}>
            Cancel
          </ButtonLink>
          {rows.length ? (
            <form action={moveUpAction}>
              <input type="hidden" name="back" value={back} />
              {rows.map((r) => (
                <input key={r.id} type="hidden" name="move" value={moveUpKey(r)} />
              ))}
              <Button type="submit" variant="solid" block>
                Move up {rows.length}
              </Button>
            </form>
          ) : null}
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <p className="text-[13px] text-ds-muted">
          {rows.length ? "Posts stay approved, keep their order and go out at the new time. A time you picked yourself stays." : "Every waiting post already has the earliest open day."}
        </p>
        {rows.length ? (
          <ul className="flex flex-col divide-y divide-ds-line border-y border-ds-line" aria-label="Posts that move up">
            {rows.map((r) => (
              <li key={r.id} className="flex flex-col gap-0.5 py-2.5 text-[14px] leading-snug">
                <span className="flex min-w-0 items-center gap-2 text-ds-text">
                  <PlatformLogo platform={r.platform} size={14} />
                  <span className="min-w-0 truncate">{r.title || "Untitled clip"}</span>
                </span>
                <span className="ds-num text-ds-muted">
                  {instantText(r.from, timeZone)} {"→ "}
                  <span className="text-ds-text">{instantText(r.to, timeZone)}</span>
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </Dialog>
  );
}
