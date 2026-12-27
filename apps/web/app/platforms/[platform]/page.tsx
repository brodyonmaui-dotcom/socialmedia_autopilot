import { notFound } from "next/navigation";
import { localClock12, type Platform } from "@autopilot/core";
import { AppFrame } from "../../../components/AppFrame.js";
import { InstagramPosts, parsePostsTab } from "../../../components/platforms/InstagramPosts.js";
import { CatchupCard } from "../../../components/platforms/CatchupCard.js";
import { SnapchatShare } from "../../../components/platforms/SnapchatShare.js";
import {
  Badge,
  ButtonLink,
  Card,
  CardLink,
  DataList,
  DataRow,
  EmptyState,
  Icon,
  InlineNotice,
  PageHeader,
  PlatformLogo,
  StatTile,
  Thumb,
  cx,
  type IconName,
} from "../../../components/ui/index.js";
import { requireSession } from "../../../lib/auth/require.js";
import { getPool } from "../../../lib/db.js";
import { handoffContext, listHandoff } from "../../../lib/handoff/store.js";
import type { HandoffItem, HandoffList } from "../../../lib/handoff/types.js";
import { suggestionMeta } from "../../../lib/handoff/view.js";
import { ANALYTICS_DAYS, loadPlatformPage, type PlatformPageData } from "../../../lib/platforms/load.js";
import { snapchatSuggestion } from "../../../lib/platforms/snapchat.js";
import {
  connectionView,
  dayLabel,
  fmtCount,
  fmtRate,
  followerNote,
  parsePlatform,
  PLATFORM_NAME,
  replyView,
  replySendView,
  routeSentence,
  routeWord,
  todayView,
  type Tone,
} from "../../../lib/platforms/view.js";
import { ACCOUNT_CHECK_PATH, fmtForYou, loadReachCheck, type ReachRow } from "../../../lib/platforms/reach.js";
import { loadCatchupStatus } from "../../../lib/settings/ig-catchup.js";
import { zoneNotice } from "../../../lib/settings/replies.js";

export const dynamic = "force-dynamic";

type Params = Promise<{ platform: string }>;

export async function generateMetadata({ params }: { params: Params }) {
  const p = parsePlatform((await params).platform);
  return { title: `${p ? PLATFORM_NAME[p] : "Platform"} · My Socials` };
}

const TONE_TEXT: Record<Tone, string> = { neutral: "text-ds-muted", accent: "text-ds-accent-fg", warn: "text-ds-warn", danger: "text-ds-danger" };
const SHORT_REASON: Partial<Record<Platform, string>> = { tiktok: "Not collected on the free plan", snapchat: "Snapchat has no numbers API" };

/** Status card value: a word in its tone, with an icon when it needs attention (never colour alone). */
function StatusValue({ label, tone }: { label: string; tone: Tone }) {
  return (
    <span className={cx("inline-flex items-center gap-1.5 text-[14px] font-semibold", TONE_TEXT[tone])}>
      {tone === "warn" || tone === "danger" ? <Icon name="alert" size={16} /> : null}
      {label}
    </span>
  );
}

function StatusCard({ d, className }: { d: PlatformPageData; className?: string }) {
  const p = d.platform;
  const conn = connectionView(p, d.token);
  const reply = replyView(p, d.engagement, d.killEnv);
  const sending = replySendView(p, d.replyStatus);
  const rows: Array<{ icon: IconName; title: string; meta: string; value: string; tone: Tone }> = [
    { icon: "send", title: "How posts go out", meta: p === "snapchat" ? "Share sheet on your phone" : p === "tiktok" ? "Approved partner, holds the clock" : p === "youtube" ? "YouTube holds the clock" : "The server posts at each time", value: routeWord(p), tone: "neutral" },
    { icon: "lock", title: "Connection", meta: conn.detail, value: conn.label, tone: conn.tone },
    { icon: "sliders", title: "Daily limit", meta: "Change it in Settings", value: `${d.cap} a day`, tone: "neutral" },
    { icon: "reply", title: "Replies", meta: reply.detail, value: reply.label, tone: reply.tone },
    ...(sending ? [{ icon: "send" as IconName, title: "Reply sending", meta: sending.detail, value: sending.label, tone: sending.tone }] : []),
  ];
  return (
    <Card title="Status" titleId="status" action={<CardLink href="/settings">Settings</CardLink>} className={className}>
      <DataList label={`${PLATFORM_NAME[p]} status`}>
        {rows.map((r) => (
          <DataRow key={r.title} icon={r.icon} title={r.title} meta={r.meta} wrapMeta trailing={<StatusValue label={r.value} tone={r.tone} />} />
        ))}
      </DataList>
    </Card>
  );
}

function UpcomingCard({ d, className }: { d: PlatformPageData; className?: string }) {
  const name = PLATFORM_NAME[d.platform];
  return (
    <Card
      title="Next posts"
      titleId="next"
      subtitle={d.upcoming.length ? `The next ${d.upcoming.length === 1 ? "post" : `${d.upcoming.length} posts`} on ${name}` : undefined}
      action={d.upcoming.length ? <CardLink href="/calendar">Calendar</CardLink> : undefined}
      className={className}
    >
      {d.upcoming.length === 0 ? (
        <EmptyState
          icon="calendar"
          title={`Nothing scheduled for ${name}`}
          body="Approved posts show up here with their day and time."
          action={
            <ButtonLink href="/calendar" variant="outline" size="sm">
              Open the calendar
            </ButtonLink>
          }
          className="flex-1 justify-center py-2"
        />
      ) : (
        <DataList label={`Next posts on ${name}`}>
          {d.upcoming.map((u) => (
            <DataRow
              key={u.key}
              href={u.href}
              leading={<Thumb mediaId={u.mediaId} alt={`${u.title} poster`} className="w-9" />}
              title={u.title}
              meta={
                <>
                  {u.when}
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
      )}
    </Card>
  );
}

function Tiles({ d, sharedToday }: { d: PlatformPageData; sharedToday?: number }) {
  const a = d.analytics;
  const off = a && !a.collected ? (SHORT_REASON[d.platform] ?? "Not collected") : null;
  const today = todayView(sharedToday === undefined ? d.counts : { ...d.counts, sent: sharedToday }, d.cap);
  return (
    <section aria-label={`${PLATFORM_NAME[d.platform]} in numbers`} className="grid grid-cols-2 gap-3 lg:grid-cols-4 lg:gap-4">
      <StatTile icon="send" label={d.platform === "snapchat" ? "Shared today" : "Posted today"} value={today.value} note={today.note} tint={1} />
      <StatTile icon="users" label="Followers" value={off ? null : fmtCount(a?.followers)} note={off ?? followerNote(a?.followersDelta, ANALYTICS_DAYS) ?? "No numbers yet"} tint={2} />
      <StatTile icon="eye" label={`Views, ${ANALYTICS_DAYS} days`} value={off ? null : fmtCount(a?.views)} note={off ?? (a?.views == null ? "No numbers yet" : `${a.posts === 1 ? "1 post" : `${a.posts} posts`} in the range`)} tint={3} />
      <StatTile icon="heart" label="Engagement rate" value={off ? null : fmtRate(a?.engagementRate)} note={off ?? (a?.engagementRate == null ? "No numbers yet" : "Likes, comments, shares and saves per view")} tint={4} />
    </section>
  );
}

function ReachCard({ rows, anyReported, timeZone }: { rows: ReachRow[]; anyReported: boolean; timeZone: string }) {
  const when = (iso: string) => {
    try {
      return new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone }).format(new Date(iso));
    } catch {
      return iso.slice(0, 16).replace("T", " ") + " UTC";
    }
  };
  return (
    <Card
      title="Reach check"
      titleId="reach"
      subtitle="Your last 20 posts: views and how much of them came from the For You feed"
      className="mt-3 lg:mt-4"
    >
      {rows.length === 0 ? (
        <EmptyState icon="eye" title="No TikTok posts yet" body="Published posts show up here once TikTok reports on them." className="py-2" />
      ) : (
        <>
          {!anyReported ? (
            <p className="mb-3 text-[13px] leading-snug text-ds-muted">
              TikTok hasn&apos;t reported For You numbers for these posts. They need the TikTok for Business connection and arrive 1 to 2 days after posting.
            </p>
          ) : null}
          <DataList label="TikTok reach by post">
            {rows.map((r) => (
              <DataRow
                key={r.id}
                title={`${fmtCount(r.views) ?? "No"} views`}
                meta={`${when(r.postedAt)} · For You ${fmtForYou(r.forYouShare)}`}
                trailing={r.noForYou ? <Badge tone="warn">No For You reach</Badge> : undefined}
              />
            ))}
          </DataList>
        </>
      )}
    </Card>
  );
}

async function SnapchatToday({ d, list, zone, now }: { d: PlatformPageData; list: HandoffList | null; zone: string | null; now: Date }) {
  if (!zone || !list) {
    return (
      <Card title="Today’s Spotlight" titleId="today" className="lg:col-span-8">
        <EmptyState
          icon="clock"
          title="Waiting for your time zone"
          body="This page won't guess what “today” is: a wrong day could mean a double share. It's set on the server; see the Snapchat handoff runbook."
          action={
            <ButtonLink href="/calendar" variant="outline" size="sm">
              Open the calendar
            </ButtonLink>
          }
          className="flex-1 justify-center py-2"
        />
      </Card>
    );
  }
  const when = (it: HandoffItem) => `${dayLabel(it.localDay, d.today)} · ${localClock12(new Date(it.scheduledFor), zone)}`;
  if (list.today.length === 0 && list.missed.length === 0) {
    const pick = await snapchatSuggestion(getPool(), now);
    return (
      <Card title="Today’s Spotlight" titleId="today" className="lg:col-span-8">
        <EmptyState
          icon="share"
          title="Nothing to share today"
          body="Approved Snapchat posts show up here on their day. Plan one in the calendar and approve it there."
          action={
            <ButtonLink href="/calendar" variant="outline" size="sm">
              Open the calendar
            </ButtonLink>
          }
          className="justify-center py-2"
        />
        {pick ? (
          <div className="mt-4 border-t border-ds-line pt-4">
            <p className="ds-label text-ds-muted">A clip worth sending</p>
            <DataList label="Suggested clip" className="mt-2">
              <DataRow
                leading={
                  <span aria-hidden="true" className="inline-flex size-9 shrink-0 items-center justify-center rounded-ds-sm bg-ds-raised text-ds-text">
                    <PlatformLogo platform={pick.platform} size={18} />
                  </span>
                }
                title={pick.label}
                meta={suggestionMeta(pick)}
                wrapMeta
              />
            </DataList>
            <p className="mt-3 text-[13px] leading-snug text-ds-muted">The app never adds Snapchat posts on its own: plan it in the calendar if you want it.</p>
          </div>
        ) : null}
      </Card>
    );
  }
  return (
    <div className="flex flex-col gap-3 lg:col-span-8 lg:gap-4">
      {list.today.map((it) => (
        <Card key={it.id} title={it.label} titleId={`snap-${it.id}`} subtitle="Today’s Spotlight" as="article">
          <SnapchatShare item={it} when={when(it)} />
        </Card>
      ))}
      {list.missed.map((it) => (
        <Card key={it.id} title={it.label} titleId={`snap-${it.id}`} subtitle="Missed: share it, skip it or drop it" as="article">
          <SnapchatShare item={it} when={when(it)} missed />
        </Card>
      ))}
    </div>
  );
}

/**
 * /platforms/[platform] (v3): how posts go out, today against the daily limit, the account numbers, the next
 * five posts and a status list (connection, limit, replies). Snapchat adds the share-sheet handoff (moved from
 * /handoff) with its confirmations. Read-only except the Snapchat actions.
 */
export default async function PlatformPage({ params, searchParams }: { params: Params; searchParams?: Promise<Record<string, string | string[] | undefined>> }) {
  await requireSession();
  const sp = (await searchParams) ?? {};
  const flash = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string).slice(0, 300) : undefined);
  const platform = parsePlatform((await params).platform);
  if (!platform) notFound();
  const pool = getPool();
  const now = new Date();
  const d = await loadPlatformPage(pool, platform, now);
  const name = PLATFORM_NAME[platform];
  const tzNote = d.zoneSet ? null : zoneNotice("fallback");

  const header = (
    <PageHeader
      title={name}
      subtitle={routeSentence(platform)}
      className="[&_p]:max-w-[64ch]"
    />
  );

  if (platform !== "snapchat") {
    const reach = platform === "tiktok" ? await loadReachCheck(pool, now) : null;
    // Instagram: the F28 catch-up card. A page that can't read it (migration 0021 not applied yet) simply leaves it out.
    const catchup = platform === "instagram" ? await loadCatchupStatus(pool).catch(() => null) : null;
    return (
      <AppFrame active={`platforms/${platform}`}>
        {header}
        {tzNote ? (
          <InlineNotice tone="warn" className="mb-3 lg:mb-4">
            {tzNote}
          </InlineNotice>
        ) : null}
        {reach?.banner ? (
          <InlineNotice tone="warn" className="mb-3 lg:mb-4">
            TikTok may be limiting your account. Run Account check in the TikTok app: {ACCOUNT_CHECK_PATH}.
          </InlineNotice>
        ) : null}
        {d.hiddenPosts ? (
          <InlineNotice tone="warn" className="mb-3 lg:mb-4">
            {d.hiddenPosts === 1 ? "1 YouTube video from the last 60 days is" : `${d.hiddenPosts} YouTube videos from the last 60 days are`} set to private or unlisted, so nobody can find {d.hiddenPosts === 1 ? "it" : "them"}. If that&apos;s not what you want, set {d.hiddenPosts === 1 ? "it" : "them"} to Public in YouTube Studio.
          </InlineNotice>
        ) : null}
        <Tiles d={d} />
        <div className="mt-3 grid grid-cols-1 gap-3 lg:mt-4 lg:grid-cols-12 lg:gap-4">
          {platform === "instagram" ? <InstagramPosts tab={parsePostsTab(sp.posts)} upcoming={d.upcoming} now={now} today={d.today} timeZone={d.timeZone} className="lg:col-span-8" /> : <UpcomingCard d={d} className="lg:col-span-8" />}
          <StatusCard d={d} className="lg:col-span-4" />
        </div>
        {reach ? <ReachCard rows={reach.rows} anyReported={reach.anyReported} timeZone={d.timeZone} /> : null}
        {catchup ? (
          <div id="catchup" className="mt-3 scroll-mt-20 lg:mt-4">
            {flash("note") ? (
              <InlineNotice tone="info" live className="mb-3 lg:mb-4">
                {flash("note")}
              </InlineNotice>
            ) : null}
            {flash("error") ? (
              <InlineNotice tone="danger" live className="mb-3 lg:mb-4">
                {flash("error")}
              </InlineNotice>
            ) : null}
            <CatchupCard status={catchup} timeZone={d.timeZone} />
          </div>
        ) : null}
      </AppFrame>
    );
  }

  // Snapchat: "today" needs the creator zone; without it the handoff never guesses (no UTC fallback here).
  const ctx = handoffContext();
  const list = ctx.timeZone ? await listHandoff(pool, now, ctx.timeZone, ctx.blocklist) : null;
  return (
    <AppFrame active="platforms/snapchat">
      {header}
      {tzNote ? (
        <InlineNotice tone="warn" className="mb-3 lg:mb-4">
          {tzNote}
        </InlineNotice>
      ) : null}
      <Tiles d={d} sharedToday={ctx.timeZone ? d.counts.sent : 0} />
      <div className="mt-3 grid grid-cols-1 gap-3 lg:mt-4 lg:grid-cols-12 lg:gap-4">
        <SnapchatToday d={d} list={list} zone={ctx.timeZone} now={now} />
        {/* As tall as what's in them: Safari squeezes two full-height cards into one row and cuts the text off. */}
        <div className="flex flex-col gap-3 *:h-auto lg:col-span-4 lg:gap-4">
          <StatusCard d={d} />
          <UpcomingCard d={d} />
        </div>
      </div>
    </AppFrame>
  );
}
