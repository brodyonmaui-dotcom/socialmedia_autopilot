import { AppFrame } from "../../components/AppFrame.js";
import { loadFrameCounts } from "../../components/frame-counts.js";
import { PushNudge } from "../../components/notifications/PushNudge.js";
import { AskSheet } from "../../components/review/AskSheet.js";
import { ClaudeList } from "../../components/review/ClaudeList.js";
import { EditJobs } from "../../components/review/EditJobs.js";
import { Moments } from "../../components/review/Moments.js";
import { ReviewCardView } from "../../components/review/ReviewCards.js";
import { ButtonLink, EmptyState, InlineNotice, PageHeader } from "../../components/ui/index.js";
import { requireSession } from "../../lib/auth/require.js";
import { creatorZone } from "../../lib/calendar/load.js";
import { getPool } from "../../lib/db.js";
import { serverPushKey } from "../../lib/push/status.js";
import { trialAllowed, trialNote } from "../../lib/settings/ig-trial.js";
import { loadReview } from "../../lib/review/load.js";

export const dynamic = "force-dynamic";
export const metadata = { title: "Review · My Socials" };

type SearchParams = Promise<Record<string, string | string[] | undefined>>;
const param = (v: string | string[] | undefined) => (typeof v === "string" ? v.slice(0, 300) : undefined);

/**
 * What Claude is making (its list, with the time left), and the finished videos waiting for your OK. Nothing here is scheduled until you press Approve & schedule
 * (the library's normal approve path). Redo and Discard never delete anything.
 */
export default async function ReviewPage({ searchParams }: { searchParams: SearchParams }) {
  await requireSession();
  const sp = await searchParams;
  const pool = getPool();
  const now = new Date();
  const [counts, data] = await Promise.all([
    loadFrameCounts(pool).catch(() => ({})),
    loadReview(pool, now, creatorZone().timeZone).catch((e: unknown) => {
      console.error("review: load failed", e instanceof Error ? e.message : e);
      return null;
    }),
  ]);
  const note = param(sp.note);
  const error = param(sp.error);
  return (
    <AppFrame active="review" counts={counts}>
      <PageHeader
        title="Review"
        subtitle="Videos Claude made from your clips. Approve the ones you like; nothing posts until you do."
        action={
          <div className="flex items-center gap-2">
            <ButtonLink href="/styles" variant="outline">
              Edit styles
            </ButtonLink>
            <AskSheet primary />
          </div>
        }
      />
      {note ? (
        <InlineNotice tone="info" live className="mb-3 lg:mb-4">
          {note}
        </InlineNotice>
      ) : null}
      {error ? (
        <InlineNotice tone="danger" live className="mb-3 lg:mb-4">
          {error}
        </InlineNotice>
      ) : null}
      <PushNudge vapidPublicKey={serverPushKey()} />
      {data === null ? (
        <InlineNotice tone="danger">Review couldn&apos;t load. If you just deployed, apply migrations 0019, 0020 and 0022 (docs/runbooks/migrations.md).</InlineNotice>
      ) : (
        <>
          <ClaudeList initial={data.list} />
          <Moments items={data.moments} />
          <EditJobs initial={data.jobs} elsewhere={data.list.rows.map((r) => r.id)} />
          {data.cards.length === 0 && data.list.rows.length > 0 ? (
            <div className="rounded-ds-lg border border-ds-line bg-ds-card">
              <EmptyState icon="check" title="Nothing to review right now" body="You've looked at everything. The videos on Claude's list show up here when they're done." />
            </div>
          ) : data.cards.length === 0 ? (
            <div className="rounded-ds-lg border border-ds-line bg-ds-card">
              <EmptyState
                icon="film"
                title="Nothing to review yet"
                body="Tap Make an edit and say what you want, or let Claude pick. Finished videos land here so you can approve, change or redo them. Nothing is posted without you."
              />
            </div>
          ) : (
            <ul aria-label="Edits to review" className="flex flex-col gap-3 lg:gap-4">
              {data.cards.map((c, i) => (
                <li key={c.item.mediaId}>
                  <ReviewCardView card={c} first={i === 0} trial={{ on: data.trial.on, note: trialAllowed(data.trial) ? null : trialNote(data.trial) }} />
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </AppFrame>
  );
}
