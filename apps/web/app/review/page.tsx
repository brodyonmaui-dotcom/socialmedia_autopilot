import { AppFrame } from "../../components/AppFrame.js";
import { loadFrameCounts } from "../../components/frame-counts.js";
import { PushNudge } from "../../components/notifications/PushNudge.js";
import { EditJobs } from "../../components/review/EditJobs.js";
import { MakeEditsSheet } from "../../components/review/MakeEditsSheet.js";
import { ReviewCardView } from "../../components/review/ReviewCards.js";
import { WaitingList } from "../../components/review/WaitingList.js";
import { ButtonLink, EmptyState, InlineNotice, PageHeader } from "../../components/ui/index.js";
import { requireSession } from "../../lib/auth/require.js";
import { creatorZone } from "../../lib/calendar/load.js";
import { getPool } from "../../lib/db.js";
import { AUTO_EDIT_TYPE_HINT } from "../../lib/library/type-bulk.js";
import { serverPushKey } from "../../lib/push/status.js";
import { loadReview } from "../../lib/review/load.js";

export const dynamic = "force-dynamic";
export const metadata = { title: "Review · My Socials" };

type SearchParams = Promise<Record<string, string | string[] | undefined>>;
const param = (v: string | string[] | undefined) => (typeof v === "string" ? v.slice(0, 300) : undefined);

/**
 * F27 A2: the edits the app made, waiting for your OK. Nothing here is scheduled until you press Approve & schedule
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
        subtitle="Edits the app made from your clips. Approve the ones you like; nothing posts until you do."
        action={
          <div className="flex items-center gap-2">
            <ButtonLink href="/styles" variant="outline">
              Edit styles
            </ButtonLink>
            <MakeEditsSheet primary />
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
          <WaitingList items={data.waiting} />
          <EditJobs initial={data.jobs} elsewhere={data.waiting.map((w) => w.redoId)} />
          {data.cards.length === 0 && data.waiting.length > 0 ? (
            <div className="rounded-ds-lg border border-ds-line bg-ds-card">
              <EmptyState icon="check" title="Nothing else to review" body="You've looked at everything. The new versions show up here when they're done." />
            </div>
          ) : data.cards.length === 0 ? (
            <div className="rounded-ds-lg border border-ds-line bg-ds-card">
              <EmptyState
                icon="film"
                title="Nothing to review yet"
                body={<>Tap Make edits (top of the page) and the app cuts your unused gym clips into short videos. They land here so you can approve, change or redo them. Nothing is posted without you. <span className="block pt-2">{AUTO_EDIT_TYPE_HINT}.</span></>}
              />
            </div>
          ) : (
            <ul aria-label="Edits to review" className="flex flex-col gap-3 lg:gap-4">
              {data.cards.map((c) => (
                <li key={c.item.mediaId}>
                  <ReviewCardView card={c} />
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </AppFrame>
  );
}
