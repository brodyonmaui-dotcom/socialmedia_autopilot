import { localClock12, localDate } from "@autopilot/core";
import { REMAKE_CHIPS } from "@autopilot/media/src/cloud-remake.js";
import Link from "next/link";
import { notFound } from "next/navigation";
import { AppFrame } from "../../../../components/AppFrame.js";
import { verdictTone } from "../../../../components/platforms/InstagramPosts.js";
import { RemakeSheet } from "../../../../components/platforms/RemakeSheet.js";
import { Badge, ButtonLink, Card, DataList, DataRow, InlineNotice, PageHeader, StatTile, Thumb } from "../../../../components/ui/index.js";
import { requireSession } from "../../../../lib/auth/require.js";
import { creatorZone } from "../../../../lib/calendar/load.js";
import { getPool } from "../../../../lib/db.js";
import { isUuid } from "../../../../lib/library/data.js";
import { judgePost, latest, loadIgPosts, type IgPoint } from "../../../../lib/platforms/ig-posts.js";
import { loadTries } from "../../../../lib/platforms/ig-remakes.js";
import { dayLabel, fmtCount } from "../../../../lib/platforms/view.js";

export const dynamic = "force-dynamic";
export const metadata = { title: "Reel · My Socials" };

const secs = (v: number | null | undefined) => (v == null ? null : `${Math.round(v * 10) / 10} s`);
const age = (p: IgPoint) => {
  const d = Math.max(1, Math.round(p.ageH / 24));
  return p.ageH < 20 ? "First day" : `After ${d} ${d === 1 ? "day" : "days"}`;
};

/** One posted Instagram reel: how it did, against his others, and "Remake this trial". */
export default async function PostPage({ params }: { params: Promise<{ platform: string; post: string }> }) {
  await requireSession();
  const { platform, post: id } = await params;
  if (platform !== "instagram" || !isUuid(id)) notFound();
  const pool = getPool();
  const now = new Date();
  const { timeZone } = creatorZone();
  const [all, [post]] = await Promise.all([loadIgPosts(pool, { now }), loadIgPosts(pool, { now, itemIds: [id] })]);
  if (!post) notFound();
  const tries = await loadTries(pool, post, now, timeZone);
  const j = judgePost(post, all, now);
  const last = latest(post);
  const posted = new Date(post.postedAt);
  const today = localDate(now, timeZone);
  const kind = post.trial ? "Trial reel" : "Regular reel";
  return (
    <AppFrame active="platforms/instagram">
      <PageHeader title={post.title} subtitle={`${kind} · ${dayLabel(localDate(posted, timeZone), today)}, ${localClock12(posted, timeZone)}`} back={{ href: `/platforms/instagram?posts=${post.trial ? "trials" : "posted"}`, label: post.trial ? "Trial reels" : "Posted" }} />
      {post.refused ? (
        <InlineNotice tone="warn" className="mb-3 lg:mb-4">
          Instagram didn&apos;t take this one as a trial reel, so it went out as a regular reel.
        </InlineNotice>
      ) : null}
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-12 lg:gap-4">
        <Card title="How it did" titleId="numbers" action={j.label ? <Badge tone={verdictTone(j.verdict)}>{j.label}</Badge> : undefined} className="lg:col-span-8">
          <p className="text-[15px] text-ds-text">{j.text}</p>
          {j.hint ? <p className="mt-1 text-[14px] text-ds-muted">{j.hint}</p> : null}
          {last ? (
            <>
              <section aria-label="Numbers" className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
                <StatTile icon="eye" label="Views" value={fmtCount(last.views)} note={last.reach == null ? undefined : `${fmtCount(last.reach)} people`} tint={1} />
                <StatTile icon="clock" label="Watched" value={secs(last.avgWatchS)} note={post.durationS ? `on average, of ${secs(post.durationS)}` : "on average"} tint={2} />
                <StatTile icon="alert" label="Gone in 3 s" value={last.skippedPct == null ? null : `${Math.round(last.skippedPct)}%`} note={last.skippedPct == null ? "No number yet" : "Lower is better"} tint={3} />
                <StatTile icon="heart" label="Likes" value={fmtCount(last.likes)} note={[last.saves == null ? null : `${fmtCount(last.saves)} saves`, last.shares == null ? null : `${fmtCount(last.shares)} shares`].filter(Boolean).join(" · ") || undefined} tint={4} />
              </section>
              {post.points.length > 1 ? (
                <DataList label="Views over time" className="mt-4">
                  {post.points.slice(-7).map((p) => (
                    <DataRow key={p.ageH} title={age(p)} trailing={<span className="ds-num text-[15px] font-semibold text-ds-text">{fmtCount(p.views)} views</span>} />
                  ))}
                </DataList>
              ) : null}
            </>
          ) : null}
          <div className="mt-5 flex flex-col items-start gap-3 border-t border-ds-line pt-4">
            {tries.next ? (
              <InlineNotice tone="info">
                {tries.next.text}{" "}
                <Link href={tries.next.href} className="font-semibold underline">
                  Open it
                </Link>
              </InlineNotice>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              {tries.next ? null : <RemakeSheet itemId={post.itemId} trial={post.trial} chips={REMAKE_CHIPS} />}
              {post.url ? (
                <ButtonLink href={post.url} variant="outline" target="_blank" rel="noopener noreferrer">
                  Open in Instagram
                </ButtonLink>
              ) : null}
            </div>
            <p className="text-[13px] text-ds-muted">To take this one down, open it in Instagram, tap the three dots, then Delete. Its numbers stay here.</p>
          </div>
        </Card>
        <Card title="The video" titleId="video" className="lg:col-span-4">
          <video controls playsInline preload="none" poster={`/app/media/poster/${post.mediaId}`} src={`/app/media/clip/${post.mediaId}`} aria-label={post.title} className="mx-auto aspect-[9/16] w-[min(100%,240px)] rounded-ds-sm bg-ds-raised object-cover" />
          <p className="mt-3 whitespace-pre-line text-[14px] text-ds-muted">{post.caption}</p>
        </Card>
        {tries.posted.length > 1 ? (
          <Card title="Every try of this video" titleId="tries" className="lg:col-span-12">
            <DataList label="Every try of this video">
              {tries.posted.map((t, i) => (
                <DataRow
                  key={t.itemId}
                  href={t.itemId === post.itemId ? undefined : `/platforms/instagram/${t.itemId}`}
                  leading={<Thumb mediaId={t.mediaId} alt={`${t.title} poster`} className="w-9" />}
                  title={`Try ${tries.posted.length - i}${t.itemId === post.itemId ? " (this one)" : ""}: ${t.title}`}
                  meta={`${fmtCount(latest(t)?.views) ?? "No"} views · ${dayLabel(localDate(new Date(t.postedAt), timeZone), today)}`}
                />
              ))}
            </DataList>
          </Card>
        ) : null}
      </div>
    </AppFrame>
  );
}
