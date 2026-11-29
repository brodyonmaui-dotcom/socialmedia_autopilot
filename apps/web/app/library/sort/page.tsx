import { AppFrame } from "../../../components/AppFrame.js";
import { loadFrameCounts } from "../../../components/frame-counts.js";
import { SortScreen } from "../../../components/library/index.js";
import { ButtonLink, EmptyState, PageHeader } from "../../../components/ui/index.js";
import { requireSession } from "../../../lib/auth/require.js";
import { creatorZone } from "../../../lib/calendar/load.js";
import { getPool } from "../../../lib/db.js";
import { loadSortQueue } from "../../../lib/library/sort.js";
import { toCardView } from "../../../lib/library/sort-view.js";

export const dynamic = "force-dynamic";
export const metadata = { title: "Sort your library · My Socials" };

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/** Sort your library: file each unsorted clip as Posted already, Ready to post or Archive (one tap each, with Undo). */
export default async function SortPage({ searchParams }: { searchParams: SearchParams }) {
  await requireSession();
  const sp = await searchParams;
  // `?r=` only changes the key, so "Show the next clips" starts the list again from the server.
  const r = (Array.isArray(sp.r) ? sp.r[0] : sp.r) ?? "";
  const key = /^\d{1,12}$/.test(r) ? r : "0";
  const pool = getPool();
  const counts = await loadFrameCounts(pool).catch(() => ({}));
  try {
    const queue = await loadSortQueue(pool);
    const zone = creatorZone().timeZone;
    return (
      <AppFrame active="library/sort" counts={counts}>
        <PageHeader
          title="Sort your library"
          subtitle="File each clip once: already posted, ready to post, or out of the way."
          action={
            <ButtonLink href="/library" variant="outline">
              Back to the library
            </ButtonLink>
          }
        />
        <SortScreen key={key} cards={queue.cards.map((c) => toCardView(c, zone))} total={queue.total} />
      </AppFrame>
    );
  } catch (err) {
    console.error(`sort page failed: ${(err as Error).name}`);
    return (
      <AppFrame active="library/sort" counts={counts}>
        <PageHeader title="Sort your library" subtitle="File each clip once." />
        <div className="rounded-ds-lg border border-ds-line bg-ds-card">
          <EmptyState
            icon="alert"
            title="The clips couldn't load"
            body="Something went wrong reading your library. Nothing was changed. Try again in a moment."
            action={
              <ButtonLink href="/library/sort" variant="outline" size="sm">
                Try again
              </ButtonLink>
            }
          />
        </div>
      </AppFrame>
    );
  }
}
