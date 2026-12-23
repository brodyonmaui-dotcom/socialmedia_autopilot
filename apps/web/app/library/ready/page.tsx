import { AppFrame } from "../../../components/AppFrame.js";
import { loadFrameCounts } from "../../../components/frame-counts.js";
import { ReadyPass } from "../../../components/library/ReadyPass.js";
import { ButtonLink, InlineNotice, PageHeader } from "../../../components/ui/index.js";
import { requireSession } from "../../../lib/auth/require.js";
import { creatorZone } from "../../../lib/calendar/load.js";
import { getPool } from "../../../lib/db.js";
import { loadReadyPass } from "../../../lib/library/ready.js";

export const dynamic = "force-dynamic";
export const metadata = { title: "Go through Ready · My Socials" };

/** Go through Ready: one clip at a time, make an edit, keep, archive, or say it's only a raw take. */
export default async function ReadyPage() {
  await requireSession();
  const pool = getPool();
  const [counts, data] = await Promise.all([
    loadFrameCounts(pool).catch(() => ({})),
    loadReadyPass(pool).catch((err: unknown) => {
      console.error(`ready page failed: ${(err as Error).name}`);
      return null;
    }),
  ]);
  return (
    <AppFrame active="library" counts={counts}>
      <PageHeader
        title="Go through Ready"
        subtitle="Ready should only hold finished videos."
        action={
          <ButtonLink href="/library" variant="outline">
            Back to the library
          </ButtonLink>
        }
      />
      {data ? <ReadyPass data={data} timeZone={creatorZone().timeZone} /> : <InlineNotice tone="danger">The clips couldn&apos;t load. Nothing was changed. Try again in a moment.</InlineNotice>}
    </AppFrame>
  );
}
