"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import { approveReviewAction, discardReviewAction, judgeCaptionAction } from "../../app/review/actions.js";
import type { ReviewCard } from "../../lib/review/load.js";
import { cardTemplateLines } from "../../lib/review/make.js";
import { cardState, fmtLength, REVIEW_PLATFORMS, toggleIn, typeName, WRITE_CAPTION_NOTE, type ReviewPlatform } from "../../lib/review/view.js";
import { Badge, ButtonLink, Chip, ChipButton, ConfirmSheet, Icon, InlineNotice, Input, PlatformLogo, Textarea } from "../ui/index.js";
import { RedoSheet } from "./RedoSheet.js";

/** One card per edit waiting in Review: player, caption, platforms with their next open times, judge chip, the four buttons. */
export function ReviewCardView({ card }: { card: ReviewCard }) {
  const { item } = card;
  const router = useRouter();
  const [platforms, setPlatforms] = useState<ReviewPlatform[]>(["instagram", "tiktok", "youtube"]);
  const [caption, setCaption] = useState(card.suggestion);
  const [title, setTitle] = useState(card.title);
  const [judge, setJudge] = useState(card.judge);
  const [msg, setMsg] = useState<{ tone: "info" | "danger"; text: string } | null>(null);
  const [busy, start] = useTransition();
  const seq = useRef(0);
  const state = cardState(item.redoPending, item.cloud !== null);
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
      setMsg(null);
      const fd = new FormData();
      fd.set("mediaId", item.mediaId);
      fd.set("caption", caption);
      fd.set("title", title);
      for (const p of platforms) fd.append("platform", p);
      const r = await approveReviewAction(fd).catch(() => ({ ok: false as const, error: "Something went wrong. Check the calendar before trying again." }));
      // The card leaves Review with the video, so what happened (also a post left as a draft) goes to the top of the page.
      if (r.ok) router.push(`/review?note=${encodeURIComponent(r.note)}`);
      else setMsg({ tone: "danger", text: r.error });
    });

  const slotLines = REVIEW_PLATFORMS.filter((p) => platforms.includes(p.id));

  return (
    <article aria-label={`${typeName(item.videoType)} edit ${len}`.trim()} className="flex min-w-0 flex-col gap-4 rounded-ds-lg border border-ds-line bg-ds-card p-4 lg:flex-row lg:p-5">
      <div className="flex flex-col items-center gap-3 lg:w-[260px] lg:shrink-0">
        <video
          controls
          playsInline
          preload="metadata"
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
          {state ? <Badge tone={state.tone}>{state.label}</Badge> : null}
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
                {p.label}: {card.slots[p.id] ?? "no open time in the next 7 days"}
              </li>
            ))}
          </ul>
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
          helper={noCaptionAdvice ? WRITE_CAPTION_NOTE : "A suggestion to start from. Edit freely: no places, at most 5 hashtags."}
        />
        {platforms.includes("youtube") ? <Input label="YouTube title" maxLength={100} autoComplete="off" value={title} onChange={(e) => setTitle(e.target.value)} helper="Leave empty and YouTube stays a draft." /> : null}

        <div className="flex flex-wrap items-center gap-2">
          <Chip tone={judge.tone === "ok" ? "accent" : "warn"} icon={judge.tone === "ok" ? "check" : "alert"} wrap>
            {judge.label}
          </Chip>
        </div>

        {msg ? (
          <InlineNotice tone={msg.tone === "info" ? "info" : "danger"} live>
            {msg.text}
          </InlineNotice>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          <ConfirmSheet
            triggerLabel="Approve & schedule"
            triggerVariant="solid"
            triggerClassName="flex-1 sm:flex-none"
            disabled={busy || platforms.length === 0 || item.redoPending}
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
                      <span className="min-w-0 flex-1 text-ds-text">{p.label}</span>
                      <span className="ds-num shrink-0 text-ds-muted">{card.slots[p.id] ?? "no open time"}</span>
                    </li>
                  ))}
                </ul>
                <p className="text-[13px] text-ds-muted">A post without a caption, or with a problem the check finds, stays a draft in the calendar.</p>
              </div>
            }
          />
          <ButtonLink href={`/studio?from=${encodeURIComponent(item.mediaId)}`} variant="outline" className="flex-1 sm:flex-none">
            Edit in Studio
          </ButtonLink>
          <RedoSheet mediaId={item.mediaId} disabled={busy || item.redoPending} onDone={(note) => setMsg({ tone: "info", text: note })} className="flex-1 sm:flex-none" />
          <ConfirmSheet
            triggerLabel="Discard"
            triggerVariant="ghost"
            triggerTone="danger"
            title="Discard this edit?"
            confirmLabel="Discard"
            body="The video is archived (not deleted) and its clips go back into the pool for new edits."
            onConfirm={async () => {
              const r = await discardReviewAction(item.mediaId);
              if (r.ok) router.refresh();
              else setMsg({ tone: "danger", text: r.error });
            }}
          />
        </div>
      </div>
    </article>
  );
}
