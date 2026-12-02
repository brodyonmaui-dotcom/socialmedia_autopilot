import { setCatchupAutoAction } from "../../app/platforms/catchup-actions.js";
import { catchupSteps, catchupSummary, formatRun } from "../../lib/platforms/catchup-view.js";
import type { CatchupStatus } from "../../lib/settings/ig-catchup.js";
import { Badge, Card, CopyButton, DataList, DataRow, Icon, InlineNotice } from "../ui/index.js";
import { CatchupAutoToggle } from "./CatchupAutoToggle.js";

/**
 * "Catch up from Instagram" (F28): read-only status of the catch-up (clips it added, the TikTok and YouTube drafts, the
 * "Needs your file" list from the last run), the two flags, and the exact steps from docs/runbooks/catchup.md. The only
 * write here is the daily-auto toggle, which stays disabled until the probe flag is set. Nothing here posts anything.
 */
export function CatchupCard({ status, timeZone, className }: { status: CatchupStatus; timeZone: string; className?: string }) {
  const summary = catchupSummary(status);
  const steps = catchupSteps();
  return (
    <Card title="Catch up from Instagram" titleId="catchup" subtitle="Turns your Instagram reels into TikTok and YouTube drafts you approve." className={className}>
      <div className="flex flex-col gap-5">
        <DataList label="Catch-up status">
          <DataRow icon="library" title="Reels brought in" meta={summary.clipsMeta} trailing={<span className="ds-num text-[15px] font-semibold text-ds-text">{status.clips}</span>} wrapMeta />
          <DataRow icon="send" title="TikTok drafts" meta={summary.tiktok} trailing={<span className="ds-num text-[15px] font-semibold text-ds-text">{status.drafts.tiktok.drafts}</span>} wrapMeta />
          <DataRow icon="send" title="YouTube drafts" meta={summary.youtube} trailing={<span className="ds-num text-[15px] font-semibold text-ds-text">{status.drafts.youtube.drafts}</span>} wrapMeta />
          <DataRow icon="clock" title="Last run" meta={status.lastRunAt ? "From the daily run or the command below" : "It hasn't run yet"} trailing={<span className="ds-num text-[14px] text-ds-muted">{formatRun(status.lastRunAt, timeZone)}</span>} wrapMeta />
          <DataRow
            icon="lock"
            title="Probe checked"
            meta="You look at the probe result, then set this flag (step 3)"
            trailing={status.probeOk ? <Badge tone="accent">Yes</Badge> : <Badge tone="warn">Not yet</Badge>}
            wrapMeta
          />
        </DataList>

        <CatchupAutoToggle on={status.auto} probeOk={status.probeOk} action={setCatchupAutoAction} />

        <section aria-labelledby="needs-file">
          <h3 id="needs-file" className="text-[15px] font-semibold text-ds-text">
            Needs your file{status.needsFileTotal ? <span className="ds-num font-normal text-ds-muted"> · {status.needsFileTotal}</span> : null}
          </h3>
          {status.needsFileTotal === 0 ? (
            <p className="mt-1 text-[14px] text-ds-muted">{status.lastRunAt ? "Nothing waiting on you from the last run." : "The list appears after the first run."}</p>
          ) : (
            <>
              <p className="mt-1 text-[13px] text-ds-muted">Instagram gives no download for these. Upload your own export of each, then Add to calendar for TikTok and YouTube only (not Instagram: it&apos;s already there).</p>
              <DataList label="Reels that need your file" className="mt-2">
                {status.needsFile.map((n) => (
                  <DataRow key={`${n.permalink}${n.date}`} href={n.permalink || undefined} external title={n.captionStart || "(no caption line)"} meta={`${n.date} · ${n.why}`} wrapMeta />
                ))}
              </DataList>
              {status.needsFileTotal > status.needsFile.length ? <p className="mt-2 text-[13px] text-ds-muted">…and {status.needsFileTotal - status.needsFile.length} more.</p> : null}
            </>
          )}
          {status.check ? <p className="mt-3 text-[13px] text-ds-muted">{status.check} reels could already be on TikTok or YouTube. They are never drafted: check them by hand (the plan command lists them).</p> : null}
        </section>

        <section aria-labelledby="catchup-steps">
          <h3 id="catchup-steps" className="text-[15px] font-semibold text-ds-text">
            The steps
          </h3>
          <p className="mt-1 text-[13px] text-ds-muted">Commands run on your server. Steps marked &quot;changes things&quot; need your OK first. Nothing is ever posted to Instagram again.</p>
          <ol className="mt-3 flex flex-col gap-3">
            {steps.map((s, i) => (
              <li key={s.title} className="flex flex-col gap-1.5 rounded-ds-sm border border-ds-line p-3">
                <p className="flex flex-wrap items-center gap-2 text-[14px] font-semibold text-ds-text">
                  <span className="ds-num text-ds-muted">{i + 1}.</span> {s.title}
                  {s.changes ? (
                    <span className="inline-flex items-center gap-1 text-[12px] font-semibold text-ds-warn">
                      <Icon name="alert" size={12} /> changes things
                    </span>
                  ) : null}
                </p>
                <p className="text-[13px] text-ds-muted">{s.body}</p>
                {s.command ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <code className="min-w-0 flex-1 basis-60 overflow-x-auto whitespace-pre rounded-ds-sm bg-ds-raised px-2 py-1.5 font-sans text-[12px] text-ds-text">{s.command}</code>
                    <CopyButton text={s.command} label="Copy" />
                  </div>
                ) : null}
              </li>
            ))}
          </ol>
        </section>
        {!status.probeOk ? <InlineNotice tone="info">Start at step 1. The apply step and the daily run refuse until the probe flag is set.</InlineNotice> : null}
      </div>
    </Card>
  );
}
