"use client";

import { useState, useTransition } from "react";
import { removeArchivedAction } from "../../app/library/clip-actions.js";
import type { ArchiveSpace as Space } from "../../lib/library/archive-space.js";
import { formatBytes } from "../../lib/library/upload-queue.js";
import { Button, Dialog, InlineNotice } from "../ui/index.js";

const videos = (n: number) => `${n} ${n === 1 ? "video" : "videos"}`;

/** Library → Archived: what the archived videos take up, and the button that takes them out of the app for good. */
export function ArchiveSpace({ space }: { space: Space }) {
  const [asking, setAsking] = useState(false);
  const [busy, start] = useTransition();
  const [said, setSaid] = useState<{ ok: boolean; text: string } | null>(null);
  const remove = () =>
    start(async () => {
      const r = await removeArchivedAction().catch(() => ({ ok: false as const, error: "Something went wrong. Try again." }));
      setAsking(false);
      setSaid(r.ok ? { ok: true, text: `${videos(r.removed)} removed.${r.failed ? ` ${r.failed} couldn't go yet; try again.` : ""}` } : { ok: false, text: r.error });
    });
  const { count, kept, bytes, stored, auto } = space;
  if (count === 0 && !said && !auto) return null;
  return (
    <div className="mb-3 flex flex-col gap-3 lg:mb-4">
      {said ? (
        <InlineNotice tone={said.ok ? "info" : "danger"} live>
          {said.text}
        </InlineNotice>
      ) : null}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-ds-lg border border-ds-line bg-ds-card p-4">
        <p className="min-w-0 flex-1 basis-60 text-[15px] text-ds-text">
          {count > 0 ? (
            <>
              {videos(count)} here {count === 1 ? "takes" : "take"} up space{bytes !== null && stored !== null ? `: ${formatBytes(bytes)} of the ${formatBytes(stored)} stored` : ""}.{" "}
            </>
          ) : null}
          {auto ? "Archived videos are removed from the app after 7 days." : null}
          {kept > 0 ? ` ${kept} ${kept === 1 ? "stays" : "stay"} until the edit made from ${kept === 1 ? "it" : "them"} is posted or gone.` : null}
        </p>
        {count > 0 ? (
          <Button variant="solid" disabled={busy} onClick={() => setAsking(true)}>
            Remove {count === 1 ? "it" : "them"} now
          </Button>
        ) : null}
      </div>
      <Dialog
        open={asking}
        onClose={() => setAsking(false)}
        title={`Remove ${videos(count)} from the app?`}
        footer={
          <>
            <Button variant="outline" disabled={busy} onClick={() => setAsking(false)}>
              Cancel
            </Button>
            <Button variant="solid" tone="danger" disabled={busy} onClick={remove}>
              {busy ? "Removing…" : `Remove ${videos(count)}`}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3 text-[15px] text-ds-text">
          <p>This can&rsquo;t be undone here. The copies on your phone, laptop and hard drive stay as they are.</p>
          <p>Edits you discarded were made in the app, so they have no other copy.</p>
          {auto ? null : <p>From now on, a video you archive is removed by itself after 7 days.</p>}
        </div>
      </Dialog>
    </div>
  );
}
