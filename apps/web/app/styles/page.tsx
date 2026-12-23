import { AppFrame } from "../../components/AppFrame.js";
import { loadFrameCounts } from "../../components/frame-counts.js";
import { ClaudeMemory } from "../../components/styles/ClaudeMemory.js";
import { DailyForm } from "../../components/styles/DailyForm.js";
import { SplitEditor } from "../../components/styles/SplitEditor.js";
import { TalkingForm } from "../../components/styles/TalkingForm.js";
import { TemplateCard } from "../../components/styles/TemplateCard.js";
import { TemplateLearnPanel } from "../../components/styles/TemplateLearnPanel.js";
import { LearnedPanel } from "../../components/styles/LearnedPanel.js";
import { LearnPanel } from "../../components/styles/LearnPanel.js";
import { RefinePanel } from "../../components/styles/RefinePanel.js";
import { StyleForm } from "../../components/styles/StyleForm.js";
import { Button, Card, InlineNotice, PageHeader, Stepper, TabLinks } from "../../components/ui/index.js";
import { requireSession } from "../../lib/auth/require.js";
import { getPool } from "../../lib/db.js";
import { STYLE_TYPE_LABEL, topUpText } from "../../lib/styles/form.js";
import { loadDaily, loadGymTemplates, loadStyles, loadTalking } from "../../lib/styles/load.js";
import { isStyleTab, isTalkingTab, STYLE_TABS, tabFromParam, TAB_LABEL } from "../../lib/styles/templates.js";
import { TEMPLATE_LABELS, type GymTemplate } from "@autopilot/media/src/template-settings.js";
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
  const tab = tabFromParam(sp.type);
  const pool = getPool();
  const quiet = (what: string) => (e: unknown) => {
    console.error(`styles: ${what} load failed`, e instanceof Error ? e.message : e);
    return null;
  };
  const [counts, daily, d, gym, talking] = await Promise.all([
    loadFrameCounts(pool).catch(() => ({})),
    loadDaily(pool).catch(quiet("daily")),
    isStyleTab(tab) ? loadStyles(pool, tab).catch(quiet("style")) : Promise.resolve(null),
    tab === "workout" ? loadGymTemplates(pool).catch(quiet("templates")) : Promise.resolve(null),
    isTalkingTab(tab) ? loadTalking(pool, tab).catch(quiet("talking")) : Promise.resolve(null),
  ]);
  const note = param(sp.note);
  const error = param(sp.error);
  const name = TAB_LABEL[tab];
  const st = isStyleTab(tab) ? tab : null;
  const loaded = daily !== null && (isStyleTab(tab) ? d !== null : talking !== null);
  const claudeCard =
    daily && (daily.claudeOn || daily.claudeRules.length + daily.claudeNotes.length > 0) ? (
      // First on a phone, top of the side column on a laptop.
      <div className="min-w-0 lg:col-span-5 lg:col-start-8 lg:row-start-1 [&>section]:h-auto">
        <Card title="What Claude remembers" titleId="claude" subtitle="Short rules from your feedback. Remove anything that's wrong.">
          <ClaudeMemory key={`claude-${tab}`} rules={daily.claudeRules} notes={daily.claudeNotes} scope={isTalkingTab(tab) ? "talking" : "gym"} type={tab} />
        </Card>
      </div>
    ) : null;
  const GRID = "grid grid-cols-1 gap-3 lg:grid-cols-12 lg:grid-rows-[auto_1fr] lg:gap-4";
  const MAIN = "min-w-0 lg:col-span-7 lg:col-start-1 lg:row-span-2 lg:row-start-1";
  const SIDE = `flex min-w-0 flex-col gap-3 lg:col-span-5 lg:col-start-8 lg:gap-4 [&>section]:h-auto [&>section]:shrink-0 ${claudeCard ? "lg:row-start-2" : "lg:row-span-2 lg:row-start-1"}`;
  const topUpCard = daily?.claudeOn ? (
    <Card title="Daily top-up" titleId="topup" subtitle="Off: Claude makes your edits now.">
      <p className="text-[14px] text-ds-muted">The app no longer cuts its own videos each day, so the two never use the same clips. Want one now? Tap Make an edit in Review, or under any clip in the Library.</p>
    </Card>
  ) : daily ? (
    <Card title="Daily top-up" titleId="topup" subtitle="Edits made for you each day.">
      <form action={saveTopUpAction} className="flex flex-col items-start gap-3">
        <input type="hidden" name="type" value={tab} />
        <Stepper label="Edits waiting in Review" name="topUp" defaultValue={daily.topUp} min={0} max={daily.topUpMax} />
        <p className="text-[14px] text-ds-muted">
          Each day the app tops Review up to this many edits. 0 turns it off. Currently: {topUpText(daily.topUp)} Edits never post on their own.
        </p>
        <Button type="submit" variant="outline">
          Save number
        </Button>
      </form>
    </Card>
  ) : null;
  const dailyCard = daily ? (
    <Card title="Made every day" titleId="daily" subtitle="What the daily top-up makes when you have footage.">
      <DailyForm daily={daily.daily} />
    </Card>
  ) : null;
  return (
    <AppFrame active="styles" counts={counts}>
      <PageHeader title="Edit styles" subtitle="How the app cuts your clips into videos. Changes only affect new edits." back={{ href: "/review", label: "Review" }} />
      <TabLinks ariaLabel="Video type" className="mb-3 lg:mb-4" items={STYLE_TABS.map((t) => ({ href: `/styles?type=${t}`, label: TAB_LABEL[t], active: t === tab }))} />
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
      {!loaded ? (
        <InlineNotice tone="danger">Styles couldn&apos;t load. If you just deployed, apply migrations 0020, 0022 and 0023 (docs/runbooks/migrations.md).</InlineNotice>
      ) : isTalkingTab(tab) && talking && daily ? (
        <div className={GRID}>
          {claudeCard}
          <Card title={`${name} style`} titleId="talking" subtitle="How your whole take is finished." className={MAIN} key={`talking-${tab}`}>
            <TalkingForm key={`${tab}-${JSON.stringify(talking.style)}`} type={tab} name={name} style={talking.style} sounds={daily.sounds} />
          </Card>
          <div className={SIDE}>
            <Card title="Learn from examples" titleId="learn" subtitle="Show it talking videos you like.">
              <TemplateLearnPanel key={`learn-talking`} template="talking" name="Talking" data={talking.learn} />
            </Card>
            {daily.claudeOn ? null : dailyCard}
            {topUpCard}
          </div>
        </div>
      ) : d && daily && st ? (
        <div className={GRID}>
          {claudeCard}
          <div className={`flex flex-col gap-3 lg:gap-4 [&>section]:h-auto [&>section]:shrink-0 ${MAIN}`}>
            {gym ? (
              <>
                <Card title="My split" titleId="split" subtitle="Your training days, in order.">
                  <SplitEditor key={JSON.stringify(gym.split)} split={gym.split} />
                </Card>
                {(["split-breakdown", "day-breakdown", "gym-edit"] as GymTemplate[]).map((t) => (
                  <Card key={t} title={TEMPLATE_LABELS[t]} titleId={`t-${t}`} subtitle="Options, sound and examples.">
                    <TemplateCard key={`${t}-${JSON.stringify(gym.options[t])}`} template={t} name={TEMPLATE_LABELS[t]} options={gym.options[t]} sounds={daily.sounds} learn={gym.learn[t]} />
                  </Card>
                ))}
              </>
            ) : tab === "workout" ? (
              <InlineNotice tone="danger">The template settings couldn&apos;t load. If you just deployed, apply migration 0023 (docs/runbooks/migrations.md).</InlineNotice>
            ) : (
              <InlineNotice>Physique videos use the beat montage below. The split, day and gym-edit templates are for Workout clips.</InlineNotice>
            )}
            <Card title={`${name} beat-montage style`} titleId="style" subtitle={tab === "workout" ? "The older quick-cut edit. Still used for “Beat montage (old)”." : "The settings every new edit follows."} key={`form-${tab}`}>
              <StyleForm key={`${tab}-${JSON.stringify(d.style)}`} style={d.style} sounds={d.sounds} />
            </Card>
          </div>
          <div className={SIDE}>
            {daily.claudeOn ? null : dailyCard}
            <Card title="What the editor has learned" titleId="learned" subtitle="From your Redo feedback. Remove anything that's wrong.">
              <LearnedPanel key={`learned-${tab}`} type={st} learned={d.learned} />
            </Card>
            <Card title="Learn montage style from examples" titleId="learn" subtitle="Show it videos you like.">
              <LearnPanel key={`learn-${tab}`} type={st} learn={d.learn} candidates={d.candidates} />
            </Card>
            <Card title="Tell it what to change" titleId="refine" subtitle="Describe it; check the changes; save.">
              <RefinePanel key={`refine-${tab}`} type={st} aiAvailable={d.aiAvailable} />
            </Card>
            <Card title="Preview with my clips" titleId="preview" subtitle="Try the saved style on real footage.">
              <form action={previewStyleAction} className="flex flex-col items-start gap-3">
                <input type="hidden" name="type" value={st} />
                <p className="text-[14px] text-ds-muted">Makes one {STYLE_TYPE_LABEL[st].toLowerCase()} beat montage from your unused clips with the saved style. It waits in Review; nothing is posted.</p>
                <Button type="submit" variant="outline">
                  Make a preview
                </Button>
              </form>
            </Card>
            {topUpCard}
          </div>
        </div>
      ) : null}
    </AppFrame>
  );
}
