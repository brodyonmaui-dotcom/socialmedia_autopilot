/** Asking Claude for an edit, and the list it works off: plain words, order and times. Pure (no DB, no React). */
import { localClock12, localDate } from "@autopilot/core";
import type { CloudTemplate } from "@autopilot/media/src/cloud-rules.js";
import { editorRun, queueTimes, sessionLive, startingAt, type CloudQueue, type JobTime, type OpenAsk, type WorkStage } from "@autopilot/media/src/cloud-queue.js";

export interface AskStyle {
  value: "" | CloudTemplate;
  label: string;
  hint: string;
}
/** The style drop-down, in its order. */
export const ASK_STYLES: readonly AskStyle[] = [
  { value: "", label: "Claude decides", hint: "Claude picks the style that fits." },
  { value: "gym-edit", label: "Gym edit", hint: "One lift or a few, cut to a song." },
  { value: "day-breakdown", label: "Day breakdown", hint: "One workout day, exercise by exercise." },
  { value: "split-breakdown", label: "Split breakdown", hint: "A few training days in one short video." },
  { value: "talking", label: "Talking video", hint: "You talking, with the words on screen." },
  { value: "montage", label: "Trading edit", hint: "Charts and clips over your voice or a song." },
];
export const askStyle = (v: string | null | undefined): AskStyle => ASK_STYLES.find((s) => s.value === (v ?? "")) ?? ASK_STYLES[0]!;
export const ASK_PLACEHOLDER = "For example: 30 seconds, cut to the slow song, a little darker.";
export const ASK_TALK_PLACEHOLDER = "For example: the two best moments as their own videos, under a minute each.";

const STAGE_TEXT: Record<WorkStage, string> = { looking: "Looking at the footage", cutting: "Cutting it", checking: "Checking it", sending: "Sending it to Review" };

/** One video on Claude's list. */
export interface ListRow {
  /** The request, the Redo, or "own". */
  id: string;
  kind: "ask" | "redo" | "own";
  title: string;
  /** What he said about it. */
  said: string | null;
  chips: string[];
  /** Its picture (null = no clip picked). */
  thumbId: string | null;
  /** Names of the clips he picked. */
  clips: string[];
  /** 0 to 1 while it's being made; null = it hasn't started. */
  share: number | null;
  /** "Cutting it"; null = it hasn't started. */
  stage: string | null;
  /** "About 4 min left" / "Starts around 8:48 AM, ready around 9:00 AM". */
  when: string;
  /** Why the last try failed, or why it can't be made. */
  problem: string | null;
  cant: boolean;
  first: boolean;
  /** The version he sent back. */
  old: { mediaId: string; clipUrl: string; posterUrl: string | null; byClaude: boolean } | null;
  /** "Sent 20 min ago". */
  sent: string | null;
}
export interface ClaudeList {
  rows: ListRow[];
  /** What Claude is doing, or when it starts. */
  head: string;
  /** A session that should have started hasn't been heard of. */
  late: boolean;
  /** Being worked on right now: look again soon. */
  live: boolean;
  /** "Start now" makes sense: it's set up, and nobody is at work or on the way. */
  canStart: boolean;
}

export interface RedoInput {
  id: string;
  mediaId: string;
  title: string;
  style: string;
  said: string | null;
  chips: string[];
  clipUrl: string;
  posterUrl: string | null;
  /** false = the app's own editor makes it, right away. */
  byClaude: boolean;
  failed: boolean;
  /** Why Claude can't make it (it stopped trying). */
  cant: string | null;
  at: string;
  sent: string;
}

const MIN = 60_000;
/** "around 8:48 AM", "tomorrow around 8:48 AM". */
export function aroundText(at: Date, now: Date, timeZone: string): string {
  return `${localDate(at, timeZone) === localDate(now, timeZone) ? "" : "tomorrow "}around ${localClock12(at, timeZone)}`;
}
/** An estimate is never exact: up to the next 5 minutes. */
const roundUp = (d: Date) => new Date(Math.ceil(d.getTime() / (5 * MIN)) * 5 * MIN);

export function whenText(t: JobTime, now: Date, timeZone: string): string {
  if (t.stage) {
    const left = Math.max(1, Math.ceil((t.readyAt.getTime() - now.getTime()) / MIN));
    return `${t.slow ? "Takes longer than usual, about" : "About"} ${left} min left`;
  }
  const ready = roundUp(t.readyAt);
  return t.startsAt.getTime() - now.getTime() < MIN ? `Next up, ready ${aroundText(ready, now, timeZone)}` : `Starts ${aroundText(t.startsAt, now, timeZone)}, ready ${aroundText(ready, t.startsAt, timeZone)}`;
}

/** A file name without its folder and ending. */
export const clipName = (name: string | null): string => (name ?? "a clip").replace(/^.*[\\/]/, "").replace(/\.[^.]*$/, "");

export function askTitle(a: Pick<OpenAsk, "style" | "clips" | "remake">): string {
  if (a.remake) return `New try of “${a.remake.title}”`;
  const what = a.style ? askStyle(a.style).label : "An edit";
  if (a.clips.length === 0) return a.style ? what : "Claude picks the clips and the style";
  return `${what} from ${a.clips.length === 1 ? clipName(a.clips[0]!.name) : `${a.clips.length} clips`}`;
}

/** The list in the order it's made: the one marked first, what he sent back, then what he asked for. What can't be made comes last. */
export function buildClaudeList(o: { asks: readonly OpenAsk[]; redos: readonly RedoInput[]; queue: CloudQueue; now: Date; timeZone: string; agoText: (at: string) => string; startable?: boolean }): ClaudeList {
  const { queue: q, now, timeZone } = o;
  const live = sessionLive(q, now);
  const coming = live ? null : startingAt(q, now);
  const next = editorRun(now, timeZone);
  const redos = o.redos.filter((r) => r.byClaude && !r.cant).sort((a, b) => a.at.localeCompare(b.at));
  const can = o.asks.filter((a) => !a.cant);
  const own = live ? q.work.find((w) => w.id === "own") : undefined;

  const ordered: Array<{ id: string; style: string | null; row: Omit<ListRow, "share" | "stage" | "when"> }> = [
    ...(own ? [{ id: "own", style: null, row: { id: "own", kind: "own" as const, title: own.name ?? "An idea of its own", said: null, chips: [], thumbId: null, clips: [], problem: null, cant: false, first: false, old: null, sent: null } }] : []),
    ...can.filter((a) => a.first).map(askRow),
    ...redos.map((r) => ({ id: r.id, style: r.style, row: redoRow(r) })),
    ...can.filter((a) => !a.first).map(askRow),
  ];
  function askRow(a: OpenAsk) {
    const thumb = a.clips.find((c) => c.hasPoster);
    return {
      id: a.id,
      style: a.style as string | null,
      row: { id: a.id, kind: "ask" as const, title: askTitle(a), said: a.words || null, chips: [], thumbId: thumb?.id ?? null, clips: a.clips.map((c) => clipName(c.name)), problem: a.cant ?? (a.lastError ? `The last try didn't work: ${a.lastError}` : null), cant: !!a.cant, first: a.first, old: null, sent: `Asked ${o.agoText(a.at)}` },
    };
  }
  const filing = new Set(can.filter((a) => a.filing).map((a) => a.id));
  const times = new Map(queueTimes(ordered.filter((j) => !filing.has(j.id)), q, now, coming ?? next).map((t) => [t.id, t]));
  const rows: ListRow[] = ordered.map(({ id, row }) => {
    const t = times.get(id);
    if (!t) return { ...row, share: 0.97, stage: "On its way into Review", when: "Less than a minute left" };
    return { ...row, share: t.stage ? t.share : null, stage: t.stage ? STAGE_TEXT[t.stage] : null, when: whenText(t, now, timeZone) };
  });
  // What's being made leads the list, whatever was asked first.
  const making = rows.filter((r) => r.share !== null);
  const appMade = o.redos.filter((r) => !r.byClaude).map((r): ListRow => ({ ...redoRow(r), share: null, stage: null, when: "Being made now, a few minutes" }));
  const cant = [...o.redos.filter((r) => r.cant).map(redoRow), ...o.asks.filter((a) => a.cant).map((a) => askRow(a).row)].map((row): ListRow => ({ ...row, share: null, stage: null, when: row.kind === "redo" ? "Couldn't be made, it needs you" : "Couldn't be made" }));
  const all = [...making, ...appMade, ...rows.filter((r) => r.share === null), ...cant];

  // Late: a run should have started, there was work for it, and nobody has been heard of since.
  const last = editorRun(now, timeZone, true);
  const waiting = [...can.map((a) => a.at), ...redos.map((r) => r.at)].some((at) => Date.parse(at) < last.getTime());
  const late = !live && !coming && waiting && q.seenAt !== null && Date.parse(q.seenAt) < last.getTime() - 5 * MIN && now.getTime() - last.getTime() > 20 * MIN;
  const start = aroundText(next, now, timeZone);
  const head = making.length
    ? "Claude is working on it now."
    : live
      ? "Claude is here and starts on the next one in a moment."
      : coming
        ? "Claude is getting ready. It starts in a minute or two."
      : late
        ? `Claude should have started at ${localClock12(last, timeZone)} and hasn't checked in. The next try is ${start}.`
        : all.some((r) => !r.cant)
          ? `Claude starts ${start}.`
          : `Nothing on it right now. Claude makes its own picks when it starts, ${start}.`;
  return { rows: all, head, late, live, canStart: !!o.startable && !live && !coming && next.getTime() - now.getTime() > 5 * MIN };
}

function redoRow(r: RedoInput): Omit<ListRow, "share" | "stage" | "when"> {
  return { id: r.id, kind: "redo", title: r.title, said: r.said, chips: r.chips, thumbId: r.posterUrl ? r.mediaId : null, clips: [], problem: r.cant ?? (r.failed ? "The last try didn't work. Claude tries again." : null), cant: !!r.cant, first: false, old: { mediaId: r.mediaId, clipUrl: r.clipUrl, posterUrl: r.posterUrl, byClaude: r.byClaude }, sent: `Sent back ${r.sent}` };
}

/** After sending a request: where it stands and when it should be there. */
export function askedNote(list: ClaudeList | null, id: string, o: { existing?: boolean; moved?: number } = {}): string {
  const i = list ? list.rows.findIndex((r) => r.id === id) : -1;
  const row = i >= 0 ? list!.rows[i]! : null;
  const place = row ? `${o.existing ? "It's already on" : "On"} Claude's list, number ${i + 1}. ${row.when}.` : "It's on Claude's list.";
  const moved = o.moved ? ` The ${o.moved === 1 ? "clip" : "clips"} moved from Ready to Raw takes.` : "";
  return `${place}${moved}`;
}
