"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { approveReviewAction, judgeCaptionAction } from "../../app/review/actions.js";
import type { ReviewCard } from "../../lib/review/load.js";
import { cardTemplateLines } from "../../lib/review/make.js";
import { fmtLength, RELOAD_HINT, REVIEW_PLATFORMS, toggleIn, typeName, videoFileName, WRITE_CAPTION_NOTE, type ReviewPlatform } from "../../lib/review/view.js";
import { Badge, Chip, ChipButton, ConfirmSheet, Icon, InlineNotice, Input, PlatformLogo, Textarea, Toggle } from "../ui/index.js";
import { DiscardSheet } from "./DiscardSheet.js";
import { RedoSheet } from "./RedoSheet.js";
import { SaveVideo } from "./SaveVideo.js";

/** One card per edit waiting in Review: player, caption, platforms with their next open times, judge chip, the four buttons. */
export function ReviewCardView({ card, first = false, trial }: { card: ReviewCard; first?: boolean; /** `note` = why Instagram won't take a trial reel now. */ trial: { on: boolean; note: string | null } }) {
  const { item } = card;
  const router = useRouter();
  const [platforms, setPlatforms] = useState<ReviewPlatform[]>(item.remakeOf ? ["instagram"] : ["instagram", "tiktok", "youtube"]);
  const [caption, setCaption] = useState(card.suggestion);
  const [title, setTitle] = useState(card.title);
  const [judge, setJudge] = useState(card.judge);
  const [asTrial, setAsTrial] = useState(trial.on || !!item.remakeOf);
  const [error, setError] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const seq = useRef(0);
  const len = fmtLength(item.durationS);
  const lines = cardTemplateLines(item.templateInfo);
  const noCaptionAdvice = !card.suggestion && !caption.trim();

  // Re-check the caption a moment after typing stops (server-side lint: same privacy rules as the calendar).
  useEffect(() => {
    if (caption === card.suggestion) return setJudge(card.judge);
    const mine = ++seq.current;
    const h = setTimeout(async () => {
      const j = await judgeCaptionAction(caption).catch(() => null);
      if (j && mine === seq.current) setJudge(j);
    }, 600);
    return () => clearTimeout(h);
  }, [caption, card.suggestion, card.judge]);

  const approve = () =>
    start(async () => {
      setError(null);
      const fd = new FormData();
      fd.set("mediaId", item.mediaId);
      fd.set("caption", caption);
      fd.set("title", title);
      if (!trial.note) fd.set("trial", asTrial ? "on" : "off");
      for (const p of platforms) fd.append("platform", p);
      const r = await approveReviewAction(fd).catch(() => ({ ok: false as const, error: `The app didn't answer. Check the calendar before trying again. ${RELOAD_HINT}` }));
      // The card leaves Review with the video, so what happened (also a post left as a draft) goes to the top of the page.
      if (r.ok) router.push(`/review?note=${encodeURIComponent(r.note)}`);
      else setError(r.error);
    });

  const slotLines = REVIEW_PLATFORMS.filter((p) => platforms.includes(p.id));

  return (
    <article aria-label={`${typeName(item.videoType)} edit ${len}`.trim()} className="flex min-w-0 flex-col gap-4 rounded-ds-lg border border-ds-line bg-ds-card p-4 lg:flex-row lg:p-5">
      <div className="flex flex-col items-center gap-3 lg:w-[260px] lg:shrink-0">
        <video
          controls
          playsInline
          preload={first ? "metadata" : "none"} // only the top one gets ready ahead of time
          poster={item.posterUrl ?? undefined}
          aria-label={`${typeName(item.videoType)} edit preview`}
          src={item.clipUrl}
          className="aspect-[9/16] w-[min(100%,240px)] rounded-ds-sm bg-ds-raised object-cover lg:w-full"
        />
      </div>

      <div className="flex min-w-0 flex-1 flex-col gap-4">
        <header className="flex flex-wrap items-center gap-2">
          <h3 className="ds-heading text-ds-text">{item.template === "montage" ? `${typeName(item.videoType)} edit` : item.templateLabel}</h3>
          {item.template !== "montage" ? <Badge tone="neutral">{typeName(item.videoType)}</Badge> : null}
          {len ? <span className="ds-num text-[14px] text-ds-muted">{len}</span> : null}
          <span className="text-[14px] text-ds-muted">· {item.sourceIds.length === 1 ? "1 clip" : `${item.sourceIds.length} clips`}</span>
          {card.version ? <Badge tone="neutral">{card.version}</Badge> : null}
          {item.cloud ? <Badge tone="accent">Made by Claude</Badge> : null}
          {item.remakeOf ? <Badge tone="neutral">New try</Badge> : null}
        </header>
        {item.cloud?.note ? <p className="text-[14px] text-ds-muted">{item.cloud.note}</p> : null}
        {card.version ? <p className="text-[14px] text-ds-muted">Same video, different words on screen. Put each version on a different platform, or discard the one you like less.</p> : null}
        {lines.length ? (
          <ul aria-label="What this edit shows" className="flex flex-col gap-0.5 text-[14px] text-ds-muted">
            {lines.map((l, i) => (
              <li key={`${i}-${l}`} className={i === 0 && item.templateInfo?.title ? "font-semibold text-ds-text" : undefined}>
                {l}
              </li>
            ))}
          </ul>
        ) : null}
        {item.hook && item.template === "montage" ? <p className="text-[14px] text-ds-muted">Text on the video: “{item.hook}”</p> : null}
        {card.asked !== null ? <p className="text-[14px] text-ds-muted">{card.asked ? `You asked: “${card.asked}”` : "You asked for this one."}</p> : null}
        {item.feedback ? <p className="text-[14px] text-ds-muted">Redone with your note: “{item.feedback}”</p> : null}

        <fieldset className="flex flex-col gap-2">
          <legend className="ds-label mb-1 text-ds-muted">Post to</legend>
          <div className="flex flex-wrap gap-2">
            {REVIEW_PLATFORMS.map((p) => (
              <ChipButton key={p.id} pressed={platforms.includes(p.id)} onClick={() => setPlatforms((cur) => toggleIn(cur, p.id, !cur.includes(p.id)))}>
                <span className="inline-flex items-center gap-2">
                  <PlatformLogo platform={p.id} size={16} /> {p.label}
                </span>
              </ChipButton>
            ))}
          </div>
          <ul aria-label="Next open times" className="flex flex-col gap-0.5 text-[13px] text-ds-muted">
            {slotLines.map((p) => (
              <li key={p.id} className="ds-num">
                {p.label}: {card.slots[p.id] ?? "no open time in the next 30 days"}
              </li>
            ))}
          </ul>
          {platforms.includes("instagram") ? (
            trial.note ? (
              <p className="text-[13px] text-ds-muted">{trial.note} {item.remakeOf ? "A new try only goes out as a trial reel, so it has to wait." : "Until then it goes out as a regular reel."}</p>
            ) : (
              <Toggle
                label="Instagram: as a trial reel"
                description={asTrial ? "Only people who don't follow you see it." : "It goes to your followers and your profile."}
                checked={asTrial}
                onChange={setAsTrial}
              />
            )
          ) : null}
          {platforms.includes("tiktok") && item.tiktokAsDraft ? (
            <p className="flex items-start gap-1.5 text-[13px] text-ds-text">
              <Icon name="alert" size={14} className="mt-0.5 shrink-0 text-ds-warn" />
              <span>TikTok: goes to your TikTok inbox to add a sound.</span>
            </p>
          ) : null}
        </fieldset>

        <Textarea
          label="Caption"
          rows={5}
          maxLength={2200}
          value={caption}
          onChange={(e) => setCaption(e.target.value)}
          helper={noCaptionAdvice ? WRITE_CAPTION_NOTE : "A suggestion to start from. Edit freely: no places, 3 to 5 hashtags."}
        />
        {platforms.includes("youtube") ? <Input label="YouTube title" maxLength={100} autoComplete="off" value={title} onChange={(e) => setTitle(e.target.value)} helper="Leave empty and YouTube stays a draft." /> : null}

        <div className="flex flex-wrap items-center gap-2">
          <Chip tone={judge.tone === "ok" ? "accent" : "warn"} icon={judge.tone === "ok" ? "check" : "alert"} wrap>
            {judge.label}
          </Chip>
        </div>

        {error ? (
          <InlineNotice tone="danger" live>
            {error}
          </InlineNotice>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          <ConfirmSheet
            triggerLabel="Approve & schedule"
            triggerVariant="solid"
            triggerClassName="flex-1 sm:flex-none"
            disabled={busy || platforms.length === 0}
            title="Schedule this video?"
            confirmLabel="Approve & schedule"
            onConfirm={approve}
            body={
              <div className="flex flex-col gap-3">
                <p className="flex items-center gap-2 text-[14px] font-semibold text-ds-text">
                  <Icon name="clock" size={16} className="shrink-0" />
                  It will post automatically at these times.
                </p>
                <ul className="divide-y divide-ds-line rounded-ds-sm border border-ds-line">
                  {slotLines.map((p) => (
                    <li key={p.id} className="flex items-center gap-3 px-3 py-2 text-[14px]">
                      <PlatformLogo platform={p.id} size={16} />
                      <span className="min-w-0 flex-1 text-ds-text">
                        {p.label}
                        {p.id === "instagram" && asTrial && !trial.note ? <span className="text-ds-muted"> · trial reel</span> : null}
                      </span>
                      <span className="ds-num shrink-0 text-ds-muted">{card.slots[p.id] ?? "no open time"}</span>
                    </li>
                  ))}
                </ul>
                <p className="text-[13px] text-ds-muted">A post without a caption, or with a problem the check finds, stays a draft in the calendar.</p>
              </div>
            }
          />
          <RedoSheet mediaId={item.mediaId} disabled={busy} className="flex-1 sm:flex-none" />
          <SaveVideo src={item.clipUrl} fileName={videoFileName(card.title)} className="flex-1 sm:flex-none" />
          <DiscardSheet mediaId={item.mediaId} disabled={busy} />
        </div>
      </div>
    </article>
  );
}
