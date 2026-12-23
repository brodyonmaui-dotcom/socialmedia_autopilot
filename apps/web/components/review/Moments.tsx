"use client";

import { useRouter } from "next/navigation";
import { useRef, useState, useTransition } from "react";
import { askMomentAction, skipMomentAction } from "../../app/review/ask-actions.js";
import type { MomentCard } from "../../lib/review/load.js";
import { Badge, Button, InlineNotice, posterSrc } from "../ui/index.js";

/** Parts of a long talk worth their own short, found by Claude. He plays the part and says make it or skip it. */
export function Moments({ items }: { items: MomentCard[] }) {
  if (items.length === 0) return null;
  return (
    <section aria-labelledby="moments" className="mb-3 rounded-ds-lg border border-ds-line bg-ds-card p-4 lg:mb-4 lg:p-5">
      <div className="flex items-center gap-2">
        <h2 id="moments" className="ds-heading text-ds-text">
          Moments worth pulling
        </h2>
        <Badge>{items.length}</Badge>
      </div>
      <p className="mt-1 text-[14px] text-ds-muted">Claude went through your long talks. Make this puts a moment on its list, Skip takes it away.</p>
      <ul aria-label="Moments" className="mt-3 flex flex-col divide-y divide-ds-line">
        {items.map((m) => (
          <MomentRow key={m.id} m={m} />
        ))}
      </ul>
    </section>
  );
}

function MomentRow({ m }: { m: MomentCard }) {
  const router = useRouter();
  const video = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, start] = useTransition();
  const make = () =>
    start(async () => {
      setError(null);
      const r = await askMomentAction(m.id).catch(() => ({ ok: false as const, error: "Something went wrong. Nothing was sent. Try again." }));
      if (r.ok) router.push(`/review?note=${encodeURIComponent(r.note)}`);
      else setError(r.error);
    });
  const skip = () =>
    start(async () => {
      const r = await skipMomentAction(m.id).catch(() => ({ ok: false }));
      if (r.ok) router.refresh();
      else setError("That didn't work. Reload the page and try again.");
    });
  return (
    <li className="flex min-w-0 gap-3 py-3 first:pt-0 last:pb-0">
      {/* Plays only the moment: starts at its first second, stops at its last. */}
      <video
        ref={video}
        controls
        playsInline
        preload="none"
        poster={m.hasPoster ? posterSrc(m.mediaId) : undefined}
        aria-label={`${m.title}, ${m.span}`}
        src={`${m.clipUrl}#t=${m.inS},${m.outS}`}
        onLoadedMetadata={(e) => {
          if (e.currentTarget.currentTime < m.inS) e.currentTarget.currentTime = m.inS;
        }}
        onTimeUpdate={(e) => {
          const v = e.currentTarget;
          if (v.currentTime >= m.outS && !v.paused) {
            v.pause();
            v.currentTime = m.inS;
          }
        }}
        className="aspect-[9/16] w-[96px] shrink-0 self-start rounded-ds-sm bg-ds-raised object-cover sm:w-[120px]"
      />
      <div className="flex min-w-0 flex-1 flex-col items-start gap-1.5">
        <h3 className="text-[15px] font-semibold leading-snug text-ds-text">{m.title}</h3>
        {m.said ? <p className="text-[14px] leading-snug text-ds-text">“{m.said}”</p> : null}
        {m.why ? <p className="text-[13px] text-ds-muted">{m.why}</p> : null}
        <p className="ds-num min-w-0 text-[13px] text-ds-muted [overflow-wrap:anywhere]">
          {m.span} · {m.clip}
        </p>
        <div className="mt-1 flex flex-wrap gap-2">
          <Button size="sm" disabled={busy} onClick={make}>
            Make this
          </Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={skip}>
            Skip
          </Button>
        </div>
        {error ? (
          <InlineNotice tone="danger" live>
            {error}
          </InlineNotice>
        ) : null}
      </div>
    </li>
  );
}
