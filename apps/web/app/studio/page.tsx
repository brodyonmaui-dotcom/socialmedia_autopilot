import { AppFrame } from "../../components/AppFrame.js";
import { loadFrameCounts } from "../../components/frame-counts.js";
import { StudioEditor } from "../../components/studio/StudioEditor.js";
import { InlineNotice, PageHeader } from "../../components/ui/index.js";
import { requireSession } from "../../lib/auth/require.js";
import { getPool } from "../../lib/db.js";
import { isUuid } from "../../lib/library/data.js";
import { loadAutoEdl, loadSounds, loadStudioClips } from "../../lib/studio/data.js";
import { stateFromEdl } from "../../lib/studio/editor-state.js";

export const dynamic = "force-dynamic";
export const metadata = { title: "Studio · My Socials" };

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/**
 * F24: cut clips together, add text and a sound, export a 9:16 video that lands in Ready to post.
 * F27: `?from=<mediaId>` opens an auto edit from Review (its stored EDL). Exporting never replaces anything: it makes a
 * new Studio render that lands in Ready to post like any other; the edit in Review stays until you approve or discard it.
 */
export default async function StudioPage({ searchParams }: { searchParams: SearchParams }) {
  await requireSession();
  const sp = await searchParams;
  const rawFrom = Array.isArray(sp.from) ? sp.from[0] : sp.from;
  const from = rawFrom && isUuid(rawFrom) ? rawFrom.toLowerCase() : undefined;
  const pool = getPool();
  const edl = from ? await loadAutoEdl(pool, from).catch(() => null) : null;
  const [counts, clips, sounds] = await Promise.all([
    loadFrameCounts(pool).catch(() => ({})),
    loadStudioClips(pool, { include: edl ? [...new Set(edl.clips.map((c) => c.mediaId))] : [] }),
    loadSounds(pool),
  ]);
  const usable = clips.filter((c) => c.durationS != null && c.durationS > 0).map((c) => ({ mediaId: c.mediaId, name: c.name, folder: c.folder ?? null, durationS: c.durationS as number, hasAudio: c.hasAudio }));
  const soundList = sounds.map((s) => ({ id: s.id, name: s.name, durationS: s.durationS }));
  const opened = edl ? stateFromEdl(edl, usable, soundList) : null;
  return (
    <AppFrame active="studio" counts={counts}>
      {/* No header button: on a phone it pushed the timeline below the first screen. Sounds are managed from the Sound tab. */}
      <PageHeader title="Studio" subtitle="Cut clips into one video. It waits in Ready to post." />
      {from && !edl ? (
        <InlineNotice tone="warn" className="mb-3 lg:mb-4" href="/review" linkLabel="Back to Review">
          That edit couldn&apos;t be opened (it may have been discarded). Studio is empty.
        </InlineNotice>
      ) : null}
      {opened ? (
        <InlineNotice tone="info" className="mb-3 lg:mb-4" href="/review" linkLabel="Back to Review">
          Opened from Review. Exporting makes a new video in Ready to post; the edit in Review stays there until you approve or discard it.
          {opened.dropped > 0 ? ` ${opened.dropped === 1 ? "1 piece" : `${opened.dropped} pieces`} left out (clip no longer in the library).` : ""}
        </InlineNotice>
      ) : null}
      <StudioEditor clips={usable} sounds={soundList} {...(opened ? { initial: opened.state, from } : {})} />
    </AppFrame>
  );
}
