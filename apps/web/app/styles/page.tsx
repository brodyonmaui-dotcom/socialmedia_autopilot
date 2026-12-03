import { AppFrame } from "../../components/AppFrame.js";
import { loadFrameCounts } from "../../components/frame-counts.js";
import { LearnedPanel } from "../../components/styles/LearnedPanel.js";
import { LearnPanel } from "../../components/styles/LearnPanel.js";
import { RefinePanel } from "../../components/styles/RefinePanel.js";
import { StyleForm } from "../../components/styles/StyleForm.js";
import { Button, Card, InlineNotice, PageHeader, Stepper, TabLinks } from "../../components/ui/index.js";
import { requireSession } from "../../lib/auth/require.js";
import { getPool } from "../../lib/db.js";
import { STYLE_TYPE_LABEL, topUpText, typeFromParam } from "../../lib/styles/form.js";
import { loadStyles } from "../../lib/styles/load.js";
import { previewStyleAction, saveTopUpAction } from "./actions.js";

export const dynamic = "force-dynamic";
export const metadata = { title: "Edit styles · My Socials" };

type SearchParams = Promise<Record<string, string | string[] | undefined>>;
const param = (v: string | string[] | undefined) => (typeof v === "string" ? v.slice(0, 300) : undefined);

/**
 * F27 A2: how the app cuts your clips, per type. Changing a style only affects NEW edits; nothing here schedules or
 * posts (edits wait in Review).
 */
export default async function StylesPage({ searchParams }: { searchParams: SearchParams }) {
  await requireSession();
  const sp = await searchParams;
  const type = typeFromParam(sp.type);
  const pool = getPool();
  const [counts, d] = await Promise.all([
    loadFrameCounts(pool).catch(() => ({})),
    loadStyles(pool, type).catch((e: unknown) => {
      console.error("styles: load failed", e instanceof Error ? e.message : e);
      return null;
    }),
  ]);
  const note = param(sp.note);
  const error = param(sp.error);
  const name = STYLE_TYPE_LABEL[type];
  return (
    <AppFrame active="styles" counts={counts}>
      <PageHeader title="Edit styles" subtitle="How the app cuts your clips into videos. Changes only affect new edits." back={{ href: "/review", label: "Review" }} />
      <TabLinks
        ariaLabel="Video type"
        className="mb-3 lg:mb-4"
        items={(["workout", "physique"] as const).map((t) => ({ href: `/styles?type=${t}`, label: STYLE_TYPE_LABEL[t], active: t === type }))}
      />
      {note ? (
        <InlineNotice tone="info" live className="mb-3 lg:mb-4">
          {note}
        </InlineNotice>
      ) : null}
      {error ? (
        <InlineNotice tone="danger" live className="mb-3 lg:mb-4">
          {error}
        </InlineNotice>
      ) : null}
      {d === null ? (
        <InlineNotice tone="danger">Styles couldn&apos;t load. If you just deployed, apply migrations 0020 and 0022 (docs/runbooks/migrations.md).</InlineNotice>
      ) : (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-12 lg:gap-4">
          <Card title={`${name} style`} titleId="style" subtitle="The settings every new edit follows." className="lg:col-span-7" key={`form-${type}`}>
            <StyleForm key={`${type}-${JSON.stringify(d.style)}`} style={d.style} sounds={d.sounds} />
          </Card>
          <div className="flex flex-col gap-3 lg:col-span-5 lg:gap-4 [&>section]:h-auto [&>section]:shrink-0">
            <Card title="What the editor has learned" titleId="learned" subtitle="From your Redo feedback. Remove anything that's wrong.">
              <LearnedPanel key={`learned-${type}`} type={type} learned={d.learned} />
            </Card>
            <Card title="Learn from examples" titleId="learn" subtitle="Show it videos you like.">
              <LearnPanel key={`learn-${type}`} type={type} learn={d.learn} candidates={d.candidates} />
            </Card>
            <Card title="Tell it what to change" titleId="refine" subtitle="Describe it; check the changes; save.">
              <RefinePanel key={`refine-${type}`} type={type} aiAvailable={d.aiAvailable} />
            </Card>
            <Card title="Preview with my clips" titleId="preview" subtitle="Try the saved style on real footage.">
              <form action={previewStyleAction} className="flex flex-col items-start gap-3">
                <input type="hidden" name="type" value={type} />
                <p className="text-[14px] text-ds-muted">Makes one {name.toLowerCase()} edit from your unused clips with the saved style. It waits in Review; nothing is posted.</p>
                <Button type="submit" variant="outline">
                  Make a preview
                </Button>
              </form>
            </Card>
            <Card title="Daily top-up" titleId="topup" subtitle="Edits made for you each day.">
              <form action={saveTopUpAction} className="flex flex-col items-start gap-3">
                <input type="hidden" name="type" value={type} />
                <Stepper label="Edits waiting in Review" name="topUp" defaultValue={d.topUp} min={0} max={d.topUpMax} />
                <p className="text-[14px] text-ds-muted">
                  Each day the app tops Review up to this many edits. 0 turns it off. Currently: {topUpText(d.topUp)} Edits never post on their own.
                </p>
                <Button type="submit" variant="outline">
                  Save number
                </Button>
              </form>
            </Card>
          </div>
        </div>
      )}
    </AppFrame>
  );
}
