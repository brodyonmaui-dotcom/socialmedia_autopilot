import { localDate } from "@autopilot/core";
import { getPool } from "../../lib/db.js";
import { judgePost, latest, loadIgPosts, type IgPost, type Judged } from "../../lib/platforms/ig-posts.js";
import { dayLabel, fmtCount, type UpcomingRow } from "../../lib/platforms/view.js";
import { getIgTrialReels, plannedTrials, trialStatus } from "../../lib/settings/ig-trial.js";
import { Badge, ButtonLink, Card, CardLink, DataList, DataRow, EmptyState, TabLinks, Thumb } from "../ui/index.js";

export type PostsTab = "scheduled" | "trials" | "posted";
export const parsePostsTab = (v: unknown): PostsTab => (v === "trials" || v === "posted" ? v : "scheduled");
const TABS: Array<{ id: PostsTab; label: string }> = [
  { id: "scheduled", label: "Scheduled" },
  { id: "trials", label: "Trial reels" },
  { id: "posted", label: "Posted" },
];

export const verdictTone = (v: Judged["verdict"]) => (v === "strong" ? "accent" : v === "weak" ? "warn" : "neutral");

/** "312 views · 5 days ago" is what decides which one he opens. */
function PostRow({ post, all, now, today, timeZone }: { post: IgPost; all: IgPost[]; now: Date; today: string; timeZone: string }) {
  const j = judgePost(post, all, now);
  const views = fmtCount(latest(post)?.views);
  return (
    <DataRow
      href={`/platforms/instagram/${post.itemId}`}
      leading={<Thumb mediaId={post.mediaId} alt={`${post.title} poster`} className="w-9" />}
      title={post.title}
      meta={
        <>
          {views ? `${views} views · ` : ""}
          {dayLabel(localDate(new Date(post.postedAt), timeZone), today)}
          {j.label ? <span className="sm:hidden"> · {j.label}</span> : null}
        </>
      }
      wrapMeta
      trailing={
        j.label ? (
          <span className="hidden sm:inline-flex">
            <Badge tone={verdictTone(j.verdict)}>{j.label}</Badge>
          </span>
        ) : undefined
      }
    />
  );
}

/** The Instagram page's posts: what's planned, the trial reels with their numbers, and the regular reels. */
export async function InstagramPosts({ tab, upcoming, now, today, timeZone, className }: { tab: PostsTab; upcoming: UpcomingRow[]; now: Date; today: string; timeZone: string; className?: string }) {
  const pool = getPool();
  const [trial, posts] = await Promise.all([getIgTrialReels(pool), tab === "scheduled" ? [] : loadIgPosts(pool, { now })]);
  const planned = tab === "scheduled" ? await plannedTrials(pool, trial, upcoming.map((u) => u.itemId)) : new Set<string>();
  const shown = posts.filter((p) => p.trial === (tab === "trials"));
  const empty =
    tab === "scheduled"
      ? { title: "Nothing scheduled for Instagram", body: "Approved posts show up here with their day and time." }
      : tab === "trials"
        ? { title: "No trial reels yet", body: `${trialStatus(trial)} They show up here once they're posted, and their numbers about a day later.` }
        : { title: "Nothing posted yet", body: "Regular reels the app posted show up here with their numbers." };
  return (
    <Card title="Posts" titleId="posts" action={tab === "scheduled" ? <CardLink href="/calendar">Calendar</CardLink> : undefined} className={className}>
      <TabLinks ariaLabel="Instagram posts" className="mb-3" items={TABS.map((t) => ({ href: t.id === "scheduled" ? "/platforms/instagram" : `/platforms/instagram?posts=${t.id}`, label: t.label, active: t.id === tab }))} />
      {(tab === "scheduled" ? upcoming.length : shown.length) === 0 ? (
        <EmptyState
          icon={tab === "scheduled" ? "calendar" : "film"}
          title={empty.title}
          body={empty.body}
          action={
            <ButtonLink href={tab === "scheduled" ? "/calendar" : "/review"} variant="outline" size="sm">
              {tab === "scheduled" ? "Open the calendar" : "Open Review"}
            </ButtonLink>
          }
          className="flex-1 justify-center py-2"
        />
      ) : tab === "scheduled" ? (
        <DataList label="Next posts on Instagram">
          {upcoming.map((u) => (
            <DataRow
              key={u.key}
              href={u.href}
              leading={<Thumb mediaId={u.mediaId} alt={`${u.title} poster`} className="w-9" />}
              title={u.title}
              meta={
                <>
                  {u.when}
                  {planned.has(u.itemId) ? " · trial reel" : ""}
                  <span className="sm:hidden"> · {u.statusLabel}</span>
                </>
              }
              trailing={
                <span className="hidden sm:inline-flex">
                  <Badge tone={u.tone}>{u.statusLabel}</Badge>
                </span>
              }
            />
          ))}
        </DataList>
      ) : (
        <DataList label={tab === "trials" ? "Trial reels" : "Posted reels"}>
          {shown.map((p) => (
            <PostRow key={p.itemId} post={p} all={posts} now={now} today={today} timeZone={timeZone} />
          ))}
        </DataList>
      )}
      {tab === "scheduled" ? <p className="mt-3 text-[13px] text-ds-muted">{trialStatus(trial)}</p> : null}
    </Card>
  );
}
