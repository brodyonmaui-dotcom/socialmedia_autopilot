import { AppFrame } from "../../components/AppFrame.js";
import { loadFrameCounts } from "../../components/frame-counts.js";
import { EditSound } from "../../components/sounds/EditSound.js";
import { SoundUploader } from "../../components/sounds/SoundUploader.js";
import { USE_LABEL } from "../../components/sounds/use-label.js";
import { Badge, Card, DataList, DataRow, EmptyState, InlineNotice, PageHeader } from "../../components/ui/index.js";
import { requireSession } from "../../lib/auth/require.js";
import { clock } from "../../lib/dictation/wav.js";
import { getPool } from "../../lib/db.js";
import { creatorZone } from "../../lib/calendar/load.js";
import { SOUND_RIGHTS_NOTE } from "../../lib/sounds/limits.js";
import { listSounds } from "../../lib/sounds/sounds.js";

export const dynamic = "force-dynamic";
export const metadata = { title: "Sounds · My Socials" };

type SearchParams = Promise<Record<string, string | string[] | undefined>>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

const DONE: Record<string, string> = {
  saved: "Saved.",
  archived: "Sound archived. Videos already made keep it.",
};

/** The songs and sounds edits can use (upload many at once to private storage, say what each is for; archive hides one). */
export default async function SoundsPage({ searchParams }: { searchParams: SearchParams }) {
  await requireSession();
  const sp = await searchParams;
  const pool = getPool();
  const { timeZone } = creatorZone();
  const [counts, sounds] = await Promise.all([loadFrameCounts(pool), listSounds(pool)]);
  const done = DONE[one(sp.done) ?? ""];
  const error = one(sp.error)?.slice(0, 200);
  const when = (iso: string) => new Intl.DateTimeFormat("en-US", { timeZone, month: "short", day: "numeric" }).format(new Date(iso));

  return (
    <AppFrame active="sounds" counts={counts}>
      <PageHeader title="Sounds" subtitle="Songs and sounds your edits can use." back={{ href: "/styles", label: "Edit styles" }} />
      {done ? (
        <InlineNotice tone="info" live className="mb-3 lg:mb-4">
          {done}
        </InlineNotice>
      ) : null}
      {error ? (
        <InlineNotice tone="danger" live className="mb-3 lg:mb-4">
          {error}
        </InlineNotice>
      ) : null}

      <Card title="Add sounds" className="mb-4" bodyClassName="flex flex-col gap-4">
        <p className="text-[14px] font-semibold text-ds-text">{SOUND_RIGHTS_NOTE}</p>
        <SoundUploader />
      </Card>

      {sounds.length === 0 ? (
        <div className="rounded-ds-lg border border-ds-line bg-ds-card">
          <EmptyState icon="play" title="No sounds yet" body="Add tracks you own or that are royalty-free. New edits can use them right away." />
        </div>
      ) : (
        <div className="rounded-ds-lg border border-ds-line bg-ds-card p-4">
          <DataList label="Sounds">
            {sounds.map((s) => (
              <DataRow
                key={s.id}
                icon="play"
                title={s.name}
                meta={[USE_LABEL[s.use], s.durationS ? clock(s.durationS) : "", when(s.createdAt)].filter(Boolean).join(" · ")}
                trailing={<EditSound key={`${s.name}${s.use}${s.his}`} id={s.id} name={s.name} use={s.use} his={s.his} />}
              >
                {s.his ? <p className="text-[14px] text-ds-muted">{s.his}</p> : null}
                <audio controls preload="none" src={`/app/media/sound/${encodeURIComponent(s.id)}`} aria-label={`Play ${s.name}`} className="h-11 w-full sm:max-w-[420px]" />
              </DataRow>
            ))}
          </DataList>
        </div>
      )}
      <p className="ds-helper mt-3">
        <Badge>Private</Badge> Sounds are stored privately and never posted on their own.
      </p>
    </AppFrame>
  );
}
